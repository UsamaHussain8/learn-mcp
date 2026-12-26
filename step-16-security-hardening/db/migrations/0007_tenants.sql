-- 0007: TENANTS. Where each company's data lives (TENANCY.md).
--
-- One row per company that is NOT on the default shared tier. A company with
-- no row is on the shared tier: its rows live in the shared tables, kept
-- apart by row-level security. That way a new company needs no setup, and a
-- forgotten row can only ever mean "shared", never "someone else's database".
--
-- A dedicated company's data lives in its own Neon database, reached through
-- its own Hyperdrive config. database_binding names that config's binding in
-- wrangler.jsonc (for example HYPERDRIVE_DEDICATED_1). It is a NAME, never a
-- connection string: no password is ever stored in a table.
--
-- The tenant router (src/db/router.ts) reads a company's row once per
-- request, inside a transaction acting for that company, from the shared
-- database. This table exists in every tenant database, because every
-- database gets every migration, but only the shared database's copy is read.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY,
  tier             text        NOT NULL CHECK (tier IN ('shared', 'dedicated')),
  database_binding text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- A dedicated company must name a binding, and a shared one must not, so
  -- the router never has to guess. The pattern keeps it to binding names
  -- the router also checks against its own list.
  CONSTRAINT tenants_binding_matches_tier CHECK (
    (tier = 'shared' AND database_binding IS NULL)
    OR (tier = 'dedicated' AND database_binding IS NOT NULL AND database_binding ~ '^HYPERDRIVE_DEDICATED_[0-9]+$')
  )
);

-- The same row-level security as every business table (0006): a transaction
-- acting for one company sees only that company's row, and can write no other.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON tenants TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON tenants FROM PUBLIC;
REVOKE TRUNCATE ON tenants FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON tenants FROM neon_superuser;
  END IF;
END
$$;

-- The Worker may only READ its company's row. Changing a company's tier is an
-- operator's job, done as the owner with scripts/set-tier.ts after its data
-- has been moved, never by a tool.
GRANT SELECT ON tenants TO stockroom_connector;
