-- 0018: THE EVENT OUTBOX (step 15). Every event this server announces is first
-- a row here, written in the SAME transaction as the order that caused it. So
-- the order and its event are saved together or not at all: a rolled-back
-- order (or a preview) leaves no event, and a saved one can't lose its event,
-- even if the Worker stops right after COMMIT. A queue then sends it on
-- (src/events/), and published_at records that it was handed over.
--
-- Like every table it lives in every tenant database: a dedicated company's
-- events are in its own database, next to its orders.

CREATE TABLE event_outbox (
  org_id       text        NOT NULL CHECK (org_id <> ''),
  -- The company's own event number: 1, 2, 3, ... It is the cursor a client
  -- hands back ("give me what came after 41"). It is given out while holding
  -- the company's order lock (src/events/outbox.ts), so event 42 can never
  -- become visible before 41 and a client can never skip one.
  seq          integer     NOT NULL CHECK (seq > 0),
  -- The event's identity for ever: every delivery and every poll carries the
  -- same ID, so a client that gets it twice knows it is a copy.
  event_id     uuid        NOT NULL DEFAULT gen_random_uuid(),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- What subscribers receive, as defined in src/events/definitions.ts.
  payload      jsonb       NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
  -- The rest of the step 7 tenant envelope: whose request caused it, and
  -- which. For the logs and the audit trail; never sent to a subscriber.
  user_id      text        NOT NULL CHECK (user_id <> ''),
  request_id   text        NOT NULL CHECK (request_id <> ''),
  created_at   timestamptz NOT NULL DEFAULT now(),
  -- NULL until its deliveries are on the queue. The hourly catch-up looks for these.
  published_at timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);

-- Finding what is still to publish stays quick however many events are kept.
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, seq) WHERE published_at IS NULL;

-- One row per month and target the company has reached, written in the same
-- transaction as the event. The primary key is what makes
-- sales.threshold_reached happen once, even if the target is raised and then
-- put back: a second insert for the same month and target is refused.
CREATE TABLE sales_targets_reached (
  org_id     text          NOT NULL CHECK (org_id <> ''),
  month      text          NOT NULL CHECK (month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  target     numeric(14,2) NOT NULL CHECK (target > 0),
  reached_at timestamptz   NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, month, target)
);

-- Row-level security exactly as on every business table (0006).
ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON event_outbox TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE sales_targets_reached ENABLE ROW LEVEL SECURITY;
ALTER TABLE sales_targets_reached FORCE  ROW LEVEL SECURITY;
CREATE POLICY company_rows ON sales_targets_reached TO PUBLIC
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

REVOKE TRUNCATE ON event_outbox, sales_targets_reached FROM PUBLIC;
REVOKE TRUNCATE ON event_outbox, sales_targets_reached FROM CURRENT_USER;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'neon_superuser') THEN
    REVOKE TRUNCATE ON event_outbox, sales_targets_reached FROM neon_superuser;
  END IF;
END
$$;

-- The Worker adds events, marks them published and clears old ones (after 30
-- days). It may change published_at only: what an event says is never edited.
GRANT SELECT, INSERT, DELETE ON event_outbox TO stockroom_connector;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_connector;
GRANT SELECT, INSERT ON sales_targets_reached TO stockroom_connector;
