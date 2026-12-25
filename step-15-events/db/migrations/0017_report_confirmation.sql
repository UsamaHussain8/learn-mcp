-- 0017: REPORTS OVER SEVERAL YEARS, AND THEIR SIZE (step 14).
-- generate_sales_report may now cover more than one calendar year. Such a run
-- first counts what it would read, and waits for the person who asked to
-- confirm it (the task's input_required status).
-- - to_year: the last calendar year covered. NULL means one year only: "year".
-- - size: what the "measure report" step counted (orders, order lines, first
--   and last order date). tasks/get builds the confirmation form and "page 2
--   of 5" from it. NULL until the run has counted.
--
-- The policies and grants of 0015 cover the whole table, so both columns are
-- behind row-level security like the others.

ALTER TABLE report_runs ADD COLUMN to_year integer CHECK (to_year IS NULL OR (to_year >= year AND to_year <= 2100));
ALTER TABLE report_runs ADD COLUMN size jsonb;
