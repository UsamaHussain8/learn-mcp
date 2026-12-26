-- 0015: SALES REPORTS (step 13). Two tables for the generate_sales_report
-- Workflow:
-- - report_runs: one row per run, written by start_sales_report BEFORE the
--   run starts. It records whose run it is, so get_report_status shows a
--   person only their own company's runs (row-level security) and only their
--   own (requested_by): the Workflow engine itself knows nothing of companies,
--   and would hand any run's status to anyone holding its ID. The run's steps
--   also note here which step they are on.
-- - sales_reports: one row per finished run: a year of a company's sales,
--   totalled by month, product and customer, owned by the person who asked.
--
-- The Workflow's "save report" step writes the sales_reports row. Its key is the
-- run's own ID (report_id = the Workflow instance ID), and the step writes it
-- with INSERT ... ON CONFLICT DO UPDATE, so a retried or replayed step writes
-- the same row again instead of a second copy. That key is what makes the
-- save step idempotent. Then the run waits for a company admin's approval
-- (approve_report), and its last step, "publish report", marks the report
-- published, or the run ends as refused or expired, recorded in outcome.
--
-- Like every table it lives in every tenant database: a dedicated company's
-- reports are in its own database, next to the orders they total.

CREATE TABLE report_runs (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- The Workflow instance ID, made by start_sales_report.
  report_id    uuid        NOT NULL,
  requested_by text        NOT NULL CHECK (requested_by <> ''),
  year         integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- The step the run last started, set by the step itself, for the status
  -- tool ("read orders page 3"). Set to an absolute value, so a retried step
  -- writing it again changes nothing.
  current_step text        CHECK (current_step IS NULL OR char_length(current_step) <= 256),
  -- How the run ended, once it has: published (an admin approved it),
  -- refused (someone lost the right before publishing; see outcome_reason) or
  -- expired (nobody approved it in time). NULL while it runs.
  outcome        text      CHECK (outcome IN ('published', 'refused', 'expired')),
  outcome_reason text      CHECK (outcome_reason IS NULL OR char_length(outcome_reason) <= 500),
  created_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id)
);

-- A person's own runs, newest first (get_report_status without an ID).
CREATE INDEX report_runs_by_requester ON report_runs (org_id, requested_by, created_at DESC);

CREATE TABLE sales_reports (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- The Workflow instance ID, made by the tool that starts the run.
  report_id    uuid        NOT NULL,
  -- The Better Auth user who asked for it, and who may read it. The Workflow
  -- re-checks that this person is still a member before it saves.
  requested_by text        NOT NULL CHECK (requested_by <> ''),
  year         integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- The totals as the "compute totals" step returned them (src/reports/totals.ts):
  -- overall, by month, the top products and the top customers.
  totals       jsonb       NOT NULL,
  -- How much the run read, for the status tool and the logs.
  lines_read   integer     NOT NULL CHECK (lines_read >= 0),
  pages_read   integer     NOT NULL CHECK (pages_read >= 1),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- Set again by a repeated save, so it says when the row was last written.
  saved_at     timestamptz NOT NULL DEFAULT now(),
  -- Set by "publish report", after a company admin approved the report:
  -- who approved it and when. NULL until then. Set once, never changed.
  approved_by  text        CHECK (approved_by IS NULL OR approved_by <> ''),
  published_at timestamptz,
  CHECK ((approved_by IS NULL) = (published_at IS NULL)),
  PRIMARY KEY (org_id, report_id),
  -- Every report comes from a recorded run of the same company.
  FOREIGN KEY (org_id, report_id) REFERENCES report_runs (org_id, report_id)
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE report_runs   ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_runs   FORCE  ROW LEVEL SECURITY;
ALTER TABLE sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_reports FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON report_runs TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY company_rows ON sales_reports TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON report_runs, sales_reports FROM PUBLIC;
REVOKE TRUNCATE ON report_runs, sales_reports FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON report_runs, sales_reports FROM neon_superuser;
  END IF;
END
$$;

-- Record a run and the step it is on; save a report and save it again on a
-- retry. No DELETE: runs and reports are kept as the record of what was
-- reported, for whom and when.
GRANT SELECT, INSERT, UPDATE ON report_runs   TO stockroom_connector;
GRANT SELECT, INSERT, UPDATE ON sales_reports TO stockroom_connector;
