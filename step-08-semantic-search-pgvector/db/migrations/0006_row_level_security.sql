-- 0006: ROW-LEVEL SECURITY. The database itself keeps each company's rows apart.
--
-- Until now only our own WHERE org_id = $1 did that. One forgotten filter and
-- a tool would show one company another's orders. From here, Postgres filters
-- every query on these tables to the company set for the current transaction
-- (book lessons 19.8 and 19.9):
--
--   SELECT set_config('app.tenant_id', '<company>', true);   -- true: this transaction only
--
-- src/db/tenant.ts is the only code that sets it, from the verified token.
--
-- The rules, per table:
-- - ENABLE turns row-level security on. FORCE applies it to the table's owner
--   too, so no role we connect as skips it by accident. (A role with
--   BYPASSRLS, like Neon's console-made owner, still skips it: that is why the
--   Worker uses stockroom_connector, which has none.)
-- - One policy, for every role (TO PUBLIC), not just the connector, so the
--   owner's seed script and any other client get the same rule.
-- - USING decides which existing rows a statement may see, update or delete.
--   WITH CHECK decides which rows it may write, so nobody can insert a row for
--   another company or move a row to one.
-- - current_setting('app.tenant_id', true) returns NULL when no company is
--   set, and org_id = NULL is never true: a query with no company sees nothing
--   and can write nothing. It fails closed.

ALTER TABLE customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE  ROW LEVEL SECURITY;

CREATE POLICY company_rows ON customers TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON categories TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON products TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON orders TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON order_items TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- TRUNCATE empties a whole table, every company's rows, and row-level
-- security does not apply to it. Nobody gets it: not PUBLIC, not the owner
-- running this file (an owner may revoke its own rights), and not Neon's
-- neon_superuser group, whose members would otherwise inherit it.
-- (stockroom_connector never had it: see 0005.)
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM PUBLIC;
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM neon_superuser;
  END IF;
END
$$;

-- A SECURITY DEFINER function runs with its owner's rights, and the owner may
-- bypass row-level security, so such a function would be a way around every
-- policy. PostgreSQL lets everyone (PUBLIC) run a new function by default; stop
-- that for functions the owner creates from now on, so a function is only
-- callable when a migration grants it on purpose. test/rls-gaps.test.ts fails
-- if the connector can reach any SECURITY DEFINER function, any view that
-- isn't security_invoker, or any materialized view.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
