-- 0019: ONE SMALL ROLE FOR EACH BACKGROUND SERVICE (step 16).
--
-- Some background work acts for no person: publishing saved events, noting
-- that an import's lines failed, noting how a report run ended. Until now it
-- used all of stockroom_connector's rights, so a bug there could have written
-- orders. Each now has a role that can do its one job and nothing else.
--
-- Nobody can sign in as these roles. The Worker still signs in as
-- stockroom_connector and switches for one transaction (src/db/tenant.ts):
--   SELECT set_config('role', 'stockroom_events', true)
-- which ends at COMMIT or ROLLBACK, so it is safe behind Hyperdrive's pool.
-- The connector is NOINHERIT (0005), so being a member lets it switch to these
-- roles but adds nothing to its own rights, and they have fewer than it has.
--
-- Row-level security applies to them as to everyone: every policy is TO PUBLIC.

DO $$
DECLARE
  service text;
  existing pg_roles%ROWTYPE;
BEGIN
  FOREACH service IN ARRAY ARRAY['stockroom_events', 'stockroom_import_records', 'stockroom_report_records'] LOOP
    SELECT * INTO existing FROM pg_roles WHERE rolname = service;
    -- Roles belong to the whole server, so another database on it may have made them already.
    IF NOT FOUND THEN
      EXECUTE format('CREATE ROLE %I NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT', service);
    ELSIF existing.rolsuper OR existing.rolbypassrls OR existing.rolcreaterole OR existing.rolcreatedb OR existing.rolcanlogin THEN
      RAISE EXCEPTION '% already exists with more power than this file gives it. Drop it or remove those attributes, then run the migrations again.', service;
    END IF;
    EXECUTE format('GRANT USAGE ON SCHEMA public TO %I', service);
    EXECUTE format('GRANT %I TO stockroom_connector', service);
  END LOOP;
END
$$;

-- Events: read what was saved, mark it published, clear old rows. It can't
-- add an event or change what one says.
GRANT SELECT, DELETE ON event_outbox TO stockroom_events;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_events;

-- Import records: note failed lines, recount, and mark an import stopped.
GRANT SELECT ON imports TO stockroom_import_records;
GRANT UPDATE (status, reason, rows_done, rows_failed, finished_at) ON imports TO stockroom_import_records;
GRANT SELECT, INSERT ON import_rows TO stockroom_import_records;

-- Report records: note how a run ended. Not the report itself.
GRANT SELECT ON report_runs TO stockroom_report_records;
GRANT UPDATE (outcome, outcome_reason, updated_at) ON report_runs TO stockroom_report_records;
