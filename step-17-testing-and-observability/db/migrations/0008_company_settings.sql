-- 0008: COMPANY SETTINGS. Each company's own rules, without per-company code
-- (book lesson 19.11): its currency, the month its fiscal year starts, and
-- its sales threshold.
--
-- One row per company that has changed a setting. A company with no row uses
-- the defaults in src/settings/settings.ts, so a new company needs no setup.
-- The table lives in every tenant database, like every table: a dedicated
-- company's settings are in its own database, reached through the same
-- router as its orders.
--
-- The Worker reads these through a Workers KV cache under
-- org:<orgId>:settings (src/tenant/names.ts), and clears that key whenever a
-- company's settings change. This table stays the source of truth.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY,
  -- ISO 4217 code, such as PKR or USD. Changing it relabels amounts; it does
  -- not convert any prices.
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 = January ... 12 = December. Pakistan's fiscal year starts in July (7).
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- The order total, in the company's currency, from which an order counts as
  -- large. NULL means the company hasn't set one.
  sales_threshold         numeric(14,2) CHECK (sales_threshold IS NULL OR sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user who last changed them (a Better Auth user ID), for the audit trail.
  updated_by              text          NOT NULL
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON company_settings TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_settings FROM PUBLIC;
REVOKE TRUNCATE ON company_settings FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON company_settings FROM neon_superuser;
  END IF;
END
$$;

-- Read and change its own company's row. No DELETE: going back to a default
-- is an update, so there is always one row to audit.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_connector;
