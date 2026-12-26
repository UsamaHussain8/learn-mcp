-- 0014: IMPORT ROWS. One row per CSV line the queue consumer has dealt with
-- (step 12): done (its order was saved) or failed (with a reason the user can
-- act on). The key (org_id, import_id, row) is what makes the consumer
-- idempotent: Queues delivers a message at least once, so the same message
-- can arrive twice, and a line already recorded here is never saved again.
--
-- A message's orders and its rows here are written in ONE transaction, so
-- either both are saved or neither is: there is no moment where an order
-- exists but its line isn't recorded (which a retry would save again).

CREATE TABLE import_rows (
  org_id     text    NOT NULL CHECK (org_id <> ''),
  import_id  uuid    NOT NULL,
  -- The line number in the CSV file, counting the header as line 1.
  row        integer NOT NULL CHECK (row >= 2),
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  -- The order this line became part of. Set for done, NULL for failed.
  order_id   integer,
  -- Why the line failed, in words for the user. NULL for done.
  reason     text    CHECK (reason IS NULL OR char_length(reason) <= 500),
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, row),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id),
  CHECK ((status = 'done' AND order_id IS NOT NULL AND reason IS NULL)
      OR (status = 'failed' AND order_id IS NULL AND reason IS NOT NULL))
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_rows FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON import_rows TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON import_rows FROM PUBLIC;
REVOKE TRUNCATE ON import_rows FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON import_rows FROM neon_superuser;
  END IF;
END
$$;

-- Record a line once. No UPDATE and no DELETE: a recorded line is final,
-- which is also what stops a redelivered message from changing it.
GRANT SELECT, INSERT ON import_rows TO stockroom_connector;
