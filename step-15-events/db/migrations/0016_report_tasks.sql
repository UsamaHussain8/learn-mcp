-- 0016: SALES REPORTS AS MCP TASKS (step 14). generate_sales_report hands the
-- client a task whose ID is the run's report_id, so a task needs no table of
-- its own: report_runs already says whose it is and how far it got. Two
-- things were missing:
-- - updated_at: when the run last moved on. MCP Tasks requires every task to
--   say when it last changed (lastUpdatedAt).
-- - the outcome 'cancelled': the run was stopped before it saved a report.
--   Recorded here because Cloudflare forgets an ended run after 3 days.
--
-- The policies and grants of 0015 cover the whole table, so the new column is
-- behind row-level security like the others.

ALTER TABLE report_runs ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now();
-- now() above is the moment of this migration. Runs that already exist last
-- changed before it, and when isn't known, so use when they were created.
UPDATE report_runs SET updated_at = created_at;

ALTER TABLE report_runs DROP CONSTRAINT report_runs_outcome_check;
ALTER TABLE report_runs ADD CONSTRAINT report_runs_outcome_check
  CHECK (outcome IN ('published', 'refused', 'expired', 'cancelled'));
