-- 0005: TWO ROLES. The owner runs migrations; the connector serves the Worker.
--
-- Until now the Worker signed in as the branch's owner (neondb_owner), which
-- can do anything: change the schema, drop tables, and skip row-level
-- security. From step 6 the Worker signs in, through Hyperdrive, as
-- stockroom_connector, a role that can read and write business rows and
-- nothing else (book lesson 19.8).
--
-- Why in SQL and not in the Neon console: a role made in the console, the API
-- or neonctl joins neon_superuser and gets BYPASSRLS, which skips every policy
-- the next migrations add. A role made with CREATE ROLE gets only what we
-- grant here. test/connector-role.test.ts fails if that ever stops being true.
--
-- The role has no password here, because this file is committed. After this
-- migration runs on a branch, turn sign-in on once, by hand, in the Neon SQL
-- editor of that branch (as the owner):
--   ALTER ROLE stockroom_connector WITH LOGIN PASSWORD '<a long random password>';

DO $$
DECLARE
  existing pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO existing FROM pg_roles WHERE rolname = 'stockroom_connector';
  IF NOT FOUND THEN
    -- Every power spelled out, so a reader sees what it can't do.
    -- NOINHERIT: it never picks up another role's rights through membership.
    CREATE ROLE stockroom_connector
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  ELSIF existing.rolsuper OR existing.rolbypassrls OR existing.rolcreaterole OR existing.rolcreatedb THEN
    -- Roles belong to the whole Postgres server, not one database, so on a
    -- shared server the role may already exist. Refuse one with more power
    -- than this file gives, rather than quietly granting it table rights.
    RAISE EXCEPTION 'stockroom_connector already exists with SUPERUSER, BYPASSRLS, CREATEROLE or CREATEDB. Drop it or remove those attributes, then run the migrations again.';
  END IF;
END
$$;

-- Reach the tables in public, and create nothing there. (PostgreSQL 15 and
-- newer already deny CREATE on public to ordinary roles; saying it keeps it so.)
GRANT USAGE ON SCHEMA public TO stockroom_connector;
REVOKE CREATE ON SCHEMA public FROM stockroom_connector;

-- Read and write business rows. No TRUNCATE (row-level security doesn't apply
-- to it), no REFERENCES, no TRIGGER, and it owns nothing, so it can't ALTER or
-- DROP a table either.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON customers, categories, products, orders, order_items
  TO stockroom_connector;

-- Inserting a customer, category or product draws its ID from the identity
-- column's sequence, which needs USAGE on that sequence.
GRANT USAGE ON SEQUENCE
  customers_customer_id_seq, categories_category_id_seq, products_product_id_seq
  TO stockroom_connector;

-- Deliberately NOT granted: schema_migrations (only the owner's runner writes
-- it) and the staging schema (the step 5 flat sheet, not business data the
-- Worker serves). Every later migration that adds a business table grants it
-- here explicitly; nothing is granted by default.
