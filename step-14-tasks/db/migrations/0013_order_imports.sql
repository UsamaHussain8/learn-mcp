-- 0013: ORDER IMPORTS. One row per bulk import of orders from a CSV file
-- (step 12). bulk_import_orders records the import here, then puts its rows
-- on the learn-mcp-step-12-order-imports queue in messages of up to 50 rows;
-- the Worker's queue consumer works through them in the background and keeps
-- the counts below up to date, so get_import_status can report progress.
--
-- Like every table it lives in every tenant database: a dedicated company's
-- imports are in its own database, next to the orders they create.

CREATE TABLE imports (
  org_id         text        NOT NULL CHECK (org_id <> ''),
  -- Made by the tool (crypto.randomUUID()), and carried in every message.
  import_id      uuid        NOT NULL,
  -- The Better Auth user who started it. The consumer re-checks that this
  -- person is still a member and an admin before it writes anything.
  started_by     text        NOT NULL CHECK (started_by <> ''),
  -- queued: on the queue, nothing done yet. running: the consumer has started.
  -- finished: every row is done or failed. refused: the person who started it
  -- lost the right to import, so it stopped. failed: it couldn't be queued.
  status         text        NOT NULL DEFAULT 'queued'
                             CHECK (status IN ('queued', 'running', 'finished', 'refused', 'failed')),
  rows_total     integer     NOT NULL CHECK (rows_total BETWEEN 1 AND 2000),
  messages_total integer     NOT NULL CHECK (messages_total BETWEEN 1 AND 2000),
  rows_done      integer     NOT NULL DEFAULT 0 CHECK (rows_done >= 0),
  rows_failed    integer     NOT NULL DEFAULT 0 CHECK (rows_failed >= 0),
  -- Why it was refused or failed, in words for the user. NULL otherwise.
  reason         text        CHECK (reason IS NULL OR char_length(reason) <= 500),
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK (rows_done + rows_failed <= rows_total)
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE imports FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON imports TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON imports FROM PUBLIC;
REVOKE TRUNCATE ON imports FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON imports FROM neon_superuser;
  END IF;
END
$$;

-- Record an import and update its progress. No DELETE: an import is kept as
-- the record of what was loaded, by whom and when.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_connector;
