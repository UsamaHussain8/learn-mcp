import type { Db } from "../db/client";
import { readPlaybook } from "../playbook/playbook";
import type { CreatedOrder } from "../sales/create-order";
import { readSettings } from "../settings/settings";
import type { TenantEnvelope } from "../tenant/names";
import { EVENTS, type EventName, type EventPayload } from "./definitions";

// The transactional outbox (db/migrations/0018): where an event is written
// down before anyone is told about it.
//
// Telling people first and saving second (or the other way round) always has a
// gap in which one happens without the other. Here the event is a row, saved
// in the same transaction as the order, so there is no gap: both or neither.
// Sending it is a separate job, done later from the row (publish.ts).
//
// Every function takes the transaction's db and relies on forTenant having
// opened it, so row-level security limits it to one company.

/** Events are kept this long, for clients that were away to catch up. */
export const EVENT_RETENTION_DAYS = 30;

/** One saved event, as subscribers receive it (plus its place in the company's list). */
export type SavedEvent = { seq: number; eventId: string; name: EventName; timestamp: string; data: Record<string, unknown> };

// Adds one event to the company's outbox.
async function addEvent<N extends EventName>(db: Db, tenant: TenantEnvelope, name: N, data: EventPayload<N>): Promise<void> {
  // Checked before it is saved: a payload that doesn't match its definition
  // is a bug here, and it must stop the transaction, not reach a subscriber.
  const payload = EVENTS[name].payload.parse(data);
  // The same lock createOrder takes (taking it twice in one transaction is
  // harmless). Events are numbered under it, and it is held until COMMIT, so
  // numbers become visible in order and no cursor can jump over one.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom:orders:' || $1, 0))", [tenant.orgId]);
  await db.query(
    `INSERT INTO event_outbox (org_id, seq, name, payload, user_id, request_id)
     SELECT $1, coalesce(max(seq), 0) + 1, $2, $3::jsonb, $4, $5 FROM event_outbox WHERE org_id = $1`,
    [tenant.orgId, name, JSON.stringify(payload), tenant.userId, tenant.requestId],
  );
}

/**
 * Writes the events a new order causes. Call it right after createOrder, in
 * the same transaction. Returns how many events it wrote.
 *
 * announceOrder: false is for bulk imports: a file of 2,000 old orders would
 * otherwise send every subscriber 2,000 messages. Imported orders still count
 * towards the monthly target.
 */
export async function recordOrderEvents(
  db: Db,
  tenant: TenantEnvelope,
  order: CreatedOrder,
  { announceOrder }: { announceOrder: boolean },
): Promise<number> {
  const { currency } = await readSettings(db, tenant.orgId);
  let written = 0;
  if (announceOrder) {
    await addEvent(db, tenant, "order.created", {
      order_id: order.order_id,
      order_date: order.order_date,
      customer: order.customer,
      total: order.total,
      currency,
    });
    written++;
  }

  // The threshold is the company's own monthly_sales_target, set by an admin
  // with update_company_playbook (step 10). Not set, or 0: nothing to reach.
  const target = (await readPlaybook(db, tenant.orgId)).monthly_sales_target;
  if (!target) return written;

  // "Crossed" means this very order took the month from below the target to
  // the target or above. The month is the order's own date, so a late entry
  // counts towards the month it belongs to, as in get_sales_summary.
  // Compared inside Postgres, in exact decimals rather than floating point.
  const month = order.order_date.slice(0, 7);
  const { rows } = await db.query<{ total: number; crossed: boolean }>(
    `SELECT round(sum(i.quantity * i.unit_price), 2)::float8 AS total,
            sum(i.quantity * i.unit_price) >= $4::numeric
              AND coalesce(sum(i.quantity * i.unit_price) FILTER (WHERE o.order_id <> $3), 0) < $4::numeric AS crossed
     FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
     WHERE o.org_id = $1 AND o.order_date >= $2::date AND o.order_date < $2::date + interval '1 month'`,
    [tenant.orgId, `${month}-01`, order.order_id, target],
  );
  if (!rows[0]?.crossed) return written;

  // Once per month and target, whatever happens to the target in between.
  const first = await db.query(
    "INSERT INTO sales_targets_reached (org_id, month, target) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING",
    [tenant.orgId, month, target],
  );
  if (first.rowCount !== 1) return written;
  await addEvent(db, tenant, "sales.threshold_reached", { month, total: rows[0].total, threshold: target, currency });
  return written + 1;
}

type Row = { seq: number; event_id: string; name: EventName; payload: Record<string, unknown>; created_at: Date };
const COLUMNS = "seq, event_id, name, payload, created_at";
const toEvent = (r: Row): SavedEvent => ({ seq: r.seq, eventId: r.event_id, name: r.name, timestamp: r.created_at.toISOString(), data: r.payload });

/** What came after a cursor, oldest first. truncated: some events before these are no longer kept. */
export type EventPage = { events: SavedEvent[]; cursor: string; truncated: boolean; hasMore: boolean };

/** Reads events after a cursor, of one name or (name null) of every name. cursor null means "from now": no events, only the current position. */
export async function readEventsAfter(db: Db, orgId: string, name: EventName | null, cursor: string | null, limit: number): Promise<EventPage> {
  const range = (
    await db.query<{ oldest: number; newest: number }>(
      "SELECT coalesce(min(seq), 1) AS oldest, coalesce(max(seq), 0) AS newest FROM event_outbox WHERE org_id = $1",
      [orgId],
    )
  ).rows[0]!;
  const now = String(range.newest);
  if (cursor === null) return { events: [], cursor: now, truncated: false, hasMore: false };
  // A cursor we never gave out: say that events may be missing and start from now, rather than guess.
  if (!/^\d{1,9}$/.test(cursor) || Number(cursor) > range.newest) return { events: [], cursor: now, truncated: true, hasMore: false };

  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) AND seq > $3 ORDER BY seq LIMIT $4`,
    [orgId, name, Number(cursor), limit + 1],
  );
  const hasMore = rows.length > limit;
  const events = rows.slice(0, limit).map(toEvent);
  // With nothing more waiting, move past the other event's rows too.
  return { events, cursor: hasMore ? String(events.at(-1)!.seq) : now, truncated: Number(cursor) + 1 < range.oldest, hasMore };
}

/** The company's latest events, oldest first, and the cursor to continue from. For list_recent_events' first call. */
export async function readRecentEvents(db: Db, orgId: string, name: EventName | null, limit: number): Promise<EventPage> {
  // The position first: an event saved between the two reads is then shown
  // again next time, never skipped.
  const newest = await db.query<{ newest: number }>("SELECT coalesce(max(seq), 0) AS newest FROM event_outbox WHERE org_id = $1", [orgId]);
  const { rows } = await db.query<Row>(
    `SELECT ${COLUMNS} FROM event_outbox
     WHERE org_id = $1 AND ($2::text IS NULL OR name = $2) ORDER BY seq DESC LIMIT $3`,
    [orgId, name, limit],
  );
  return { events: rows.map(toEvent).reverse(), cursor: String(newest.rows[0]!.newest), truncated: false, hasMore: false };
}

/** One event by its ID, or null if this company has no such event. */
export async function readEvent(db: Db, orgId: string, eventId: string): Promise<SavedEvent | null> {
  const { rows } = await db.query<Row>(`SELECT ${COLUMNS} FROM event_outbox WHERE org_id = $1 AND event_id = $2`, [orgId, eventId]);
  return rows[0] ? toEvent(rows[0]) : null;
}

export type UnpublishedEvent = { seq: number; eventId: string; name: EventName; tenant: TenantEnvelope };

/** Events whose deliveries aren't on the queue yet, oldest first, each with its own tenant envelope. */
export async function readUnpublished(db: Db, orgId: string, limit: number): Promise<UnpublishedEvent[]> {
  const { rows } = await db.query<{ seq: number; event_id: string; name: EventName; user_id: string; request_id: string }>(
    `SELECT seq, event_id, name, user_id, request_id FROM event_outbox
     WHERE org_id = $1 AND published_at IS NULL ORDER BY seq LIMIT $2`,
    [orgId, limit],
  );
  return rows.map((r) => ({ seq: r.seq, eventId: r.event_id, name: r.name, tenant: { orgId, userId: r.user_id, requestId: r.request_id } }));
}

/** Records that these events' deliveries are on the queue, and clears events past their keeping time. */
export async function markPublished(db: Db, orgId: string, seqs: number[]): Promise<void> {
  if (seqs.length > 0) {
    await db.query("UPDATE event_outbox SET published_at = now() WHERE org_id = $1 AND seq = ANY($2::int[]) AND published_at IS NULL", [orgId, seqs]);
  }
  // The newest event always stays, whatever its age: the next number is
  // counted from it, so numbers are never reused.
  await db.query(
    `DELETE FROM event_outbox
     WHERE org_id = $1 AND published_at IS NOT NULL AND created_at < now() - make_interval(days => $2)
       AND seq < (SELECT max(seq) FROM event_outbox WHERE org_id = $1)`,
    [orgId, EVENT_RETENTION_DAYS],
  );
}
