-- 0012: COMPANY PLAYBOOK. Each company's own sales targets, product terms and
-- sign-off steps (step 10), which the server renders into that company's
-- company-playbook skill (src/skills/playbook-skill.ts).
--
-- Plain data, never instructions: an admin sets it with update_company_playbook,
-- and the skill shows it to the model as quoted company data. The limits below
-- mirror the Zod schema in src/playbook/playbook.ts, so the database refuses
-- oversize or multi-line text even if that code changes.
--
-- One row per company that has set its playbook; a company with no row gets
-- an empty playbook ("not set"). Like every table it lives in every tenant
-- database: a dedicated company's playbook is in its own database. The Worker
-- reads it through a Workers KV cache under org:<orgId>:playbook and clears
-- that key on every change. This table stays the source of truth.

-- True when every item is 1 to max_len characters, has no spaces at either
-- end, and holds no control or line-break character, so one item is always
-- exactly one line of text. An empty list is fine. Not SECURITY DEFINER: it
-- reads nothing, it only checks the value it is given.
CREATE FUNCTION playbook_items_ok(items text[], max_len integer) RETURNS boolean
  LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
  SET search_path = pg_catalog
  RETURN coalesce(
    (SELECT bool_and(
              char_length(item) BETWEEN 1 AND max_len
              AND item = btrim(item)
              AND item !~ '[[:cntrl:]\u0085\u2028\u2029]')
       FROM unnest(items) AS item),
    true);

CREATE TABLE company_playbook (
  org_id               text          PRIMARY KEY,
  -- The company's monthly revenue target, in its own currency
  -- (company_settings.currency). NULL means not set.
  monthly_sales_target numeric(14,2) CHECK (monthly_sales_target IS NULL OR monthly_sales_target BETWEEN 0 AND 1000000000),
  -- Short terms for its products or deals, such as "Net 30 for repeat buyers".
  product_terms        text[]        NOT NULL DEFAULT '{}'
                                     CHECK (cardinality(product_terms) <= 20 AND playbook_items_ok(product_terms, 200)),
  -- The steps a deal needs before it is signed off, in order.
  sign_off_steps       text[]        NOT NULL DEFAULT '{}'
                                     CHECK (cardinality(sign_off_steps) <= 10 AND playbook_items_ok(sign_off_steps, 200)),
  updated_at           timestamptz   NOT NULL DEFAULT now(),
  -- The admin who last changed it (a Better Auth user ID), for the audit trail.
  updated_by           text          NOT NULL
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbook FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON company_playbook TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_playbook FROM PUBLIC;
REVOKE TRUNCATE ON company_playbook FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON company_playbook FROM neon_superuser;
  END IF;
END
$$;

-- Read and change its own company's row. No DELETE: clearing the playbook is
-- an update to empty values, so there is always one row to audit.
GRANT SELECT, INSERT, UPDATE ON company_playbook TO stockroom_connector;

-- 0006 stopped PUBLIC from running new functions by default, and the CHECKs
-- above call this one whenever the connector writes a row. It is not SECURITY
-- DEFINER (the rls-gaps test checks), so granting it opens no way around RLS.
GRANT EXECUTE ON FUNCTION playbook_items_ok(text[], integer) TO stockroom_connector;
