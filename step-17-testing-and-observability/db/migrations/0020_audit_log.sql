-- 0020: THE AUDIT LOG (step 16). One row per tool call, and per piece of
-- background work that acts on the company's data: who, what, when, and how it
-- ended (src/audit/audit.ts). Never arguments, names, emails or error text:
-- there is no column for them.
--
-- The Worker may only ADD rows. It has no right to read, change or delete
-- one, so nothing that runs in the Worker can hide what it did. You read it as
-- the owner, one company at a time (SECURITY.md, "Reading the audit log").
--
-- Like every table it lives in every tenant database: a dedicated company's
-- records are in its own database, next to what they describe.

CREATE TABLE audit_log (
  org_id      text        NOT NULL CHECK (org_id <> ''),
  audit_id    bigint      NOT NULL GENERATED ALWAYS AS IDENTITY,
  -- The database's own clock.
  at          timestamptz NOT NULL DEFAULT now(),
  -- A user ID, or a service such as service.events when no person is behind it.
  actor       text        NOT NULL CHECK (actor <> '' AND length(actor) <= 128),
  -- The app that called, by its OAuth client ID. NULL for background work.
  app         text        CHECK (length(app) <= 2000),
  -- A tool's name, an MCP method such as tasks/cancel, or job.<name>.
  action      text        NOT NULL CHECK (action ~ '^[a-z][a-z_./]{0,63}$'),
  result      text        NOT NULL CHECK (result IN ('ok', 'asked', 'denied', 'rate_limited', 'refused', 'failed')),
  request_id  text        NOT NULL CHECK (request_id <> '' AND length(request_id) <= 128),
  duration_ms integer     CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, audit_id)
);

-- "What happened last week?" and "What did this person do?"
CREATE INDEX audit_log_when ON audit_log (org_id, at);
CREATE INDEX audit_log_who ON audit_log (org_id, actor, at);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON audit_log TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON audit_log FROM PUBLIC;
REVOKE TRUNCATE ON audit_log FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON audit_log FROM neon_superuser;
  END IF;
END
$$;

GRANT INSERT ON audit_log TO stockroom_connector;
