import { audit } from "../audit/audit";
import { env } from "cloudflare:workers";
import { MAX_QUANTITY } from "../sales/shapes";
import { inSpan, whose } from "../spans";
import { SERVICES } from "../tenant/services";
import { hasHiddenCharacters, plain, SINGLE_LINE } from "../text";
import type { Db } from "../db/client";
import { forService, forTenant } from "../db/for-tenant";
import type { Route } from "../db/router";
import { requestPublish } from "../events/messages";
import { recordOrderEvents } from "../events/outbox";
import { createOrder, OrderInputError } from "../sales/create-order";
import type { TenantEnvelope } from "../tenant/names";
import { currentRole, type Role } from "../tenant/tenant";
import { routeFromSharedDatabase } from "../tenant/tier";
import { safeLogFields } from "../answers/errors";
import { IMPORT_COLUMNS, type ImportMessage, ImportMessageSchema, type ImportRow } from "./messages";

// The queue consumers for bulk_import_orders (step 12).
//
// - handleImportBatch: the learn-mcp-step-17-order-imports queue. Saves the
//   orders in each message and records every CSV line as done or failed.
// - handleDeadLetterBatch: the learn-mcp-step-17-order-imports-dlq queue.
//   A message lands there after its last retry; this records its lines as
//   failed, so the import still finishes instead of waiting forever.
//
// Each message is acked or retried on its own, so one bad message never makes
// Queues redeliver the good ones beside it.
//
// WHICH ERRORS RETRY
// Retry (msg.retry): anything that may work a moment later. Postgres, Neon or
// Hyperdrive unreachable, D1 unreachable, a dropped connection, a route that
// can't be read, or a bug that threw. The message's transaction rolled back,
// so nothing of it was saved, and the next attempt starts clean. After
// maxRetries (3, in cloudflare.config.ts) Queues moves it to the DLQ.
// No retry (msg.ack): anything that will fail the same way every time.
// - A message that doesn't match ImportMessageSchema, or whose import isn't
//   in its company's database, or was started by someone else: dropped and
//   logged. There is no import we can trust to record it against.
// - The person who started it is no longer an admin of the company: the
//   import is marked refused, with the reason, and its other messages skip.
// - A bad line (wrong date, unknown customer or product, quantity 0): the
//   line is recorded as failed with a reason. That's a result, not an error.
// - The import is already finished, refused or failed: nothing to do.

/** The parts of a Queues Message the handlers use, so tests can pass their own. */
export type QueueMessage = Pick<Message<unknown>, "id" | "body" | "attempts" | "ack" | "retry">;

/** Seconds before a retry: 30, 60, 120, ... at most 5 minutes, so a database that is down has time to come back. */
export function retryDelay(attempts: number): number {
  return Math.min(30 * 2 ** Math.max(attempts - 1, 0), 300);
}

/** Who may import: the same rule as the tool. A member who isn't an admin may not. */
export function mayImport(role: Role | null): role is "admin" {
  return role === "admin";
}

/** Dependencies the handlers look up, as parameters so tests can give fixed ones. */
export type ConsumerDeps = {
  lookupRoute: (orgId: string) => Promise<Route>;
  lookupRole: (userId: string, orgId: string) => Promise<Role | null>;
};

const defaultDeps = (): ConsumerDeps => ({
  lookupRoute: routeFromSharedDatabase,
  lookupRole: (userId, orgId) => currentRole(env.DB, userId, orgId),
});

type ImportState = { started_by: string; status: string; rows_total: number };

// ---------------------------------------------------------------------------
// Checking the lines
// ---------------------------------------------------------------------------

/** An order made of one or more lines that share an order_ref. */
type PlannedOrder = { ref: string; rows: number[]; orderDate: string; customer: string; lines: { product: string; quantity: number }[] };
type FailedRow = { row: number; reason: string };

// The same limits as create_order's input (src/sales/shapes.ts), plus one for
// the old system's reference. A file must not get past a check that a tool has.
const MAX_LENGTH = { order_ref: 64, customer: 254, product: 100 } as const;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function validDate(text: string): boolean {
  const m = DATE.exec(text);
  if (!m) return false;
  const d = new Date(`${text}T00:00:00Z`);
  // Date rolls 2026-02-30 over to March, so compare the parts back.
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === text && Number(m[1]) >= 2000;
}

/** Checks one line's values. Returns the reason it can't be saved, or null. */
function lineProblem(r: ImportRow, today: string): string | null {
  if (r.values.length !== IMPORT_COLUMNS.length) {
    return `Line ${r.row} has ${r.values.length} values; it needs ${IMPORT_COLUMNS.length} (${IMPORT_COLUMNS.join(", ")}).`;
  }
  const [ref, date, customer, product, quantity] = r.values.map((v) => v.trim()) as [string, string, string, string, string];
  if (!ref) return `Line ${r.row} has no order_ref.`;
  if (!validDate(date)) return `Line ${r.row}: order_date "${plain(date, 20)}" isn't a date in YYYY-MM-DD form from 2000 on.`;
  if (date > today) return `Line ${r.row}: order_date ${date} is in the future.`;
  if (!customer) return `Line ${r.row} has no customer.`;
  if (!product) return `Line ${r.row} has no product.`;
  for (const [name, value] of Object.entries({ order_ref: ref, customer, product }) as [keyof typeof MAX_LENGTH, string][]) {
    if (value.length > MAX_LENGTH[name]) return `Line ${r.row}: ${name} is longer than ${MAX_LENGTH[name]} characters.`;
    if (!SINGLE_LINE.test(value) || hasHiddenCharacters(value)) return `Line ${r.row}: ${name} contains a line break or an invisible character.`;
  }
  if (!/^\d{1,6}$/.test(quantity) || Number(quantity) < 1 || Number(quantity) > MAX_QUANTITY) {
    return `Line ${r.row}: quantity "${plain(quantity, 20)}" must be a whole number from 1 to ${MAX_QUANTITY}.`;
  }
  return null;
}

// Turns a message's lines into orders. An order is all or nothing: if any of
// its lines is wrong, every line of it fails, with the reason, so the user
// never gets half an order. The lines of one order arrive in one message
// (batchByOrder never splits an order), so this sees the whole order.
export function planOrders(rows: ImportRow[], today: string): { orders: PlannedOrder[]; failed: FailedRow[] } {
  const groups = new Map<string, ImportRow[]>();
  const failed: FailedRow[] = [];
  for (const r of rows) {
    const problem = lineProblem(r, today);
    // A line with no usable order_ref can't join an order: it fails alone.
    const ref = r.values[0]?.trim() ?? "";
    if (problem && !ref) {
      failed.push({ row: r.row, reason: problem });
      continue;
    }
    const key = ref.toLowerCase();
    groups.set(key, [...(groups.get(key) ?? []), r]);
  }

  const orders: PlannedOrder[] = [];
  for (const lines of groups.values()) {
    const ref = lines[0]!.values[0]!.trim();
    const rowNumbers = lines.map((l) => l.row);
    const failAll = (reason: string) => rowNumbers.forEach((row) => failed.push({ row, reason }));

    const problems = lines.map((l) => lineProblem(l, today)).filter((p): p is string => p !== null);
    if (problems.length > 0) {
      failAll(`Order ${plain(ref, 64)} wasn't saved: ${problems[0]}`);
      continue;
    }
    const [date, customer] = [lines[0]!.values[1]!.trim(), lines[0]!.values[2]!.trim()];
    if (lines.some((l) => l.values[1]!.trim() !== date || l.values[2]!.trim().toLowerCase() !== customer.toLowerCase())) {
      failAll(`Order ${plain(ref, 64)} wasn't saved: all its lines must have the same order_date and customer.`);
      continue;
    }
    const products = lines.map((l) => l.values[3]!.trim().toLowerCase());
    if (new Set(products).size !== products.length) {
      failAll(`Order ${plain(ref, 64)} wasn't saved: it lists the same product on two lines. Put the total quantity on one line.`);
      continue;
    }
    orders.push({
      ref,
      rows: rowNumbers,
      orderDate: date,
      customer,
      lines: lines.map((l) => ({ product: l.values[3]!.trim(), quantity: Number(l.values[4]!.trim()) })),
    });
  }
  return { orders, failed };
}

// ---------------------------------------------------------------------------
// The database side, all inside one forTenant transaction per message
// ---------------------------------------------------------------------------

// Locks the import's row until this transaction ends, so two deliveries of
// the same message (or two messages of one import) take turns on the counts.
// Row-level security shows only the envelope company's imports, so an import
// ID from another company is simply not found.
async function lockImport(db: Db, orgId: string, importId: string): Promise<ImportState | null> {
  const { rows } = await db.query<ImportState>(
    "SELECT started_by, status, rows_total FROM imports WHERE org_id = $1 AND import_id = $2 FOR UPDATE",
    [orgId, importId],
  );
  return rows[0] ?? null;
}

async function recordedRows(db: Db, orgId: string, importId: string, rows: number[]): Promise<Set<number>> {
  const { rows: found } = await db.query<{ row: number }>(
    "SELECT row FROM import_rows WHERE org_id = $1 AND import_id = $2 AND row = ANY($3::int[])",
    [orgId, importId, rows],
  );
  return new Set(found.map((r) => r.row));
}

async function recordRows(
  db: Db,
  orgId: string,
  importId: string,
  rows: { row: number; status: "done" | "failed"; orderId: number | null; reason: string | null }[],
): Promise<void> {
  if (rows.length === 0) return;
  // ON CONFLICT DO NOTHING: a line already recorded keeps its first result.
  await db.query(
    `INSERT INTO import_rows (org_id, import_id, row, status, order_id, reason)
     SELECT $1, $2, r.row, r.status, r.order_id, r.reason
     FROM unnest($3::int[], $4::text[], $5::int[], $6::text[]) AS r(row, status, order_id, reason)
     ON CONFLICT (org_id, import_id, row) DO NOTHING`,
    [orgId, importId, rows.map((r) => r.row), rows.map((r) => r.status), rows.map((r) => r.orderId), rows.map((r) => r.reason)],
  );
}

// The counts are recounted from import_rows, never added to, so a message
// counted twice can't push them past the truth. When every line is recorded,
// the import is finished.
async function updateProgress(db: Db, orgId: string, importId: string): Promise<void> {
  await db.query(
    `UPDATE imports i SET
       rows_done   = c.done,
       rows_failed = c.failed,
       status      = CASE WHEN c.done + c.failed >= i.rows_total THEN 'finished' ELSE 'running' END,
       finished_at = CASE WHEN c.done + c.failed >= i.rows_total THEN now() ELSE NULL END
     FROM (SELECT count(*) FILTER (WHERE status = 'done')::int AS done,
                  count(*) FILTER (WHERE status = 'failed')::int AS failed
           FROM import_rows WHERE org_id = $1 AND import_id = $2) c
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [orgId, importId],
  );
}

// Postgres rejected the values themselves (SQLSTATE classes 22 and 23: a
// number out of range, a constraint): the same line fails the same way on a
// retry, so it is recorded as failed instead of retried.
function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("23"));
}

// Saves each planned order inside a SAVEPOINT, so one order that fails rolls
// back only itself and the rest of the message still saves.
// An imported order counts towards the monthly sales target, so it can cause
// sales.threshold_reached (step 15), but it sends no order.created of its own:
// a file of 2,000 old orders would send every subscriber 2,000 messages.
async function saveOrders(db: Db, tenant: TenantEnvelope, orders: PlannedOrder[]) {
  const { orgId } = tenant;
  let events = 0;
  const results: { row: number; status: "done" | "failed"; orderId: number | null; reason: string | null }[] = [];
  for (const o of orders) {
    await db.query("SAVEPOINT import_order");
    try {
      const created = await createOrder(db, orgId, { customer: o.customer, orderDate: o.orderDate, lines: o.lines });
      const written = await recordOrderEvents(db, tenant, created, { announceOrder: false });
      await db.query("RELEASE SAVEPOINT import_order");
      events += written;
      for (const row of o.rows) results.push({ row, status: "done", orderId: created.order_id, reason: null });
    } catch (err) {
      if (!(err instanceof OrderInputError) && !isDataError(err)) throw err; // retry the whole message
      await db.query("ROLLBACK TO SAVEPOINT import_order");
      const why = err instanceof OrderInputError ? err.message : "the database refused one of its values.";
      const reason = `Order ${plain(o.ref, 64)} wasn't saved: ${why}`.slice(0, 500);
      for (const row of o.rows) results.push({ row, status: "failed", orderId: null, reason });
    }
  }
  return { results, events };
}

// ---------------------------------------------------------------------------
// The main queue
// ---------------------------------------------------------------------------

export type ImportOutcome =
  | { kind: "saved"; done: number; failed: number; skipped: number }
  | { kind: "refused"; reason: string }
  | { kind: "dropped"; reason: string };

// Thrown inside a message's transaction, so everything it did is undone.
class RightLost extends Error {
  constructor(readonly role: Role | null) {
    super("the person who started the import lost the right to");
  }
}

// Marks the import refused. The person has no right to act any more, so this
// isn't done in their name: it runs as the import-records service.
async function refuseImport(m: ImportMessage, database: Route["database"], role: Role | null): Promise<ImportOutcome> {
  const { orgId, userId } = m.tenant;
  return forService(SERVICES.importRecords, { orgId, database }, async (db) => {
    const imp = await lockImport(db, orgId, m.importId);
    if (!imp) return { kind: "dropped", reason: "no such import in this company" } as const;
    if (imp.started_by !== userId) return { kind: "dropped", reason: "import was started by someone else" } as const;
    if (imp.status !== "queued" && imp.status !== "running") return { kind: "dropped", reason: `import is already ${imp.status}` } as const;
    const reason =
      role === null
        ? "Stopped: the person who started this import is no longer a member of the company. Lines saved before this stay saved."
        : "Stopped: the person who started this import is no longer a company admin. Lines saved before this stay saved.";
    await db.query("UPDATE imports SET status = 'refused', reason = $3, finished_at = now() WHERE org_id = $1 AND import_id = $2", [orgId, m.importId, reason]);
    return { kind: "refused", reason } as const;
  });
}

/** Does one message's work and records it. Throws only for errors worth a retry. */
export async function processImportMessage(m: ImportMessage, deps: ConsumerDeps = defaultDeps()): Promise<ImportOutcome> {
  // The company and person come ONLY from the envelope, which the tool built
  // from the verified token. Nothing in the rows can name another company.
  const { orgId, userId, requestId } = m.tenant;
  const route = await deps.lookupRoute(orgId);
  const outcome = await importLines(m, route, deps);
  const result = { saved: "ok", refused: "denied", dropped: "refused" } as const;
  await audit(route.database, { orgId, actor: userId, app: null, action: "job.import_orders", result: result[outcome.kind], requestId });
  return outcome;
}

async function importLines(m: ImportMessage, route: Route, deps: ConsumerDeps): Promise<ImportOutcome> {
  const { orgId, userId } = m.tenant;
  // Re-checked in D1 now, right before writing, not trusted from when the
  // import was queued: the person may have been removed or demoted since.
  const role = await deps.lookupRole(userId, orgId);
  if (!mayImport(role)) return refuseImport(m, route.database, role);
  const today = new Date().toISOString().slice(0, 10);

  let events = 0;
  const save = forTenant({ orgId, database: route.database }, async (db) => {
    const imp = await lockImport(db, orgId, m.importId);
    if (!imp) return { kind: "dropped", reason: "no such import in this company" } as const;
    if (imp.started_by !== userId) return { kind: "dropped", reason: "import was started by someone else" } as const;
    if (imp.status !== "queued" && imp.status !== "running") {
      return { kind: "dropped", reason: `import is already ${imp.status}` } as const;
    }

    // Idempotency: lines already recorded for this import (by an earlier
    // delivery of this same message) are skipped, so no order is saved twice.
    const already = await recordedRows(db, orgId, m.importId, m.rows.map((r) => r.row));
    const fresh = m.rows.filter((r) => !already.has(r.row));
    const { orders, failed } = planOrders(fresh, today);
    const { results: saved, events: written } = await saveOrders(db, m.tenant, orders);
    events = written;
    await recordRows(db, orgId, m.importId, [
      ...saved,
      ...failed.map((f) => ({ row: f.row, status: "failed" as const, orderId: null, reason: f.reason.slice(0, 500) })),
    ]);
    await updateProgress(db, orgId, m.importId);
    // Once more, as the last thing before COMMIT, which is what really saves
    // the orders: 50 lines take a moment, and the person may have been removed
    // or demoted in it. Then none of this message is saved. (What is left is
    // the time of one COMMIT: roles are in D1 and orders in Neon, and no
    // transaction covers both.)
    const now = await deps.lookupRole(userId, orgId);
    if (!mayImport(now)) throw new RightLost(now);
    return {
      kind: "saved",
      done: saved.filter((s) => s.status === "done").length,
      failed: failed.length + saved.filter((s) => s.status === "failed").length,
      skipped: already.size,
    } as const;
  });
  let outcome: ImportOutcome;
  try {
    outcome = await save;
  } catch (err) {
    if (err instanceof RightLost) return refuseImport(m, route.database, err.role);
    throw err;
  }
  // Only after the commit, and it never throws: the orders are saved.
  if (events > 0) await requestPublish(m.tenant);
  return outcome;
}

function logFor(msg: QueueMessage, m: ImportMessage | null) {
  // IDs and counts only: never row values, which are business data.
  return m
    ? { messageId: msg.id, attempts: msg.attempts, requestId: m.tenant.requestId, orgId: m.tenant.orgId, importId: m.importId, part: m.part }
    : { messageId: msg.id, attempts: msg.attempts };
}

// One span for each message: whose it is, which try this is, and how it went.
function messageSpan(queue: string, msg: QueueMessage, m: ImportMessage, work: () => Promise<ImportOutcome>): Promise<ImportOutcome> {
  const facts = { ...whose(m.tenant), "messaging.destination.name": queue, "messaging.message.id": msg.id, "stockroom.attempt": msg.attempts, "stockroom.import_id": m.importId };
  return inSpan("queue.message", facts, async (add) => {
    const outcome = await work();
    add({ "stockroom.outcome": outcome.kind });
    return outcome;
  });
}

export async function handleImportBatch(batch: { messages: readonly QueueMessage[] }, deps: ConsumerDeps = defaultDeps()): Promise<void> {
  // One message at a time: each takes the company's order lock while it
  // saves, so running them side by side would only make them wait.
  for (const msg of batch.messages) {
    const parsed = ImportMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ step: "import message dropped", reason: "malformed message", ...logFor(msg, null) }));
      msg.ack();
      continue;
    }
    const m = parsed.data;
    try {
      const outcome = await messageSpan(env.ORDER_IMPORTS_QUEUE, msg, m, () => processImportMessage(m, deps));
      console.log(JSON.stringify({ step: `import message ${outcome.kind}`, ...logFor(msg, m), ...outcome }));
      msg.ack();
    } catch (err) {
      // Nothing of this message was saved (its transaction rolled back).
      console.error(JSON.stringify({ step: "import message will retry", ...logFor(msg, m), ...safeLogFields(err) }));
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}

// ---------------------------------------------------------------------------
// The dead-letter queue
// ---------------------------------------------------------------------------

export const GAVE_UP_REASON =
  "Not saved: this line's batch failed every retry (for example the database was unreachable for too long). Import this line again.";

// Records every line of a dead message that isn't recorded yet as failed,
// then recounts, which finishes the import once every line is recorded. It
// writes no orders, only failure records, so it doesn't re-check the person's
// role: telling the user what didn't happen is never a consequential action.
// No person is behind it, so it runs as the import-records service, whose
// database role can't save an order even if this code tried.
export async function processDeadImportMessage(m: ImportMessage, deps: Pick<ConsumerDeps, "lookupRoute"> = defaultDeps()): Promise<ImportOutcome> {
  const { orgId, userId } = m.tenant;
  const route = await deps.lookupRoute(orgId);
  const outcome = await forService(SERVICES.importRecords, { orgId, database: route.database }, async (db) => {
    const imp = await lockImport(db, orgId, m.importId);
    if (!imp) return { kind: "dropped", reason: "no such import in this company" } as const;
    if (imp.started_by !== userId) return { kind: "dropped", reason: "import was started by someone else" } as const;
    if (imp.status !== "queued" && imp.status !== "running") {
      return { kind: "dropped", reason: `import is already ${imp.status}` } as const;
    }
    const already = await recordedRows(db, orgId, m.importId, m.rows.map((r) => r.row));
    const missing = m.rows.filter((r) => !already.has(r.row));
    await recordRows(db, orgId, m.importId, missing.map((r) => ({ row: r.row, status: "failed" as const, orderId: null, reason: GAVE_UP_REASON })));
    await updateProgress(db, orgId, m.importId);
    return { kind: "saved", done: 0, failed: missing.length, skipped: already.size } as const;
  });
  await audit(route.database, {
    orgId, actor: SERVICES.importRecords.id, app: null, action: "job.record_failed_lines", result: outcome.kind === "saved" ? "ok" : "refused", requestId: m.tenant.requestId,
  });
  return outcome;
}

export async function handleDeadLetterBatch(
  batch: { messages: readonly QueueMessage[] },
  deps: Pick<ConsumerDeps, "lookupRoute"> = defaultDeps(),
): Promise<void> {
  for (const msg of batch.messages) {
    const parsed = ImportMessageSchema.safeParse(msg.body);
    if (!parsed.success) {
      console.error(JSON.stringify({ step: "dead import message dropped", reason: "malformed message", ...logFor(msg, null) }));
      msg.ack();
      continue;
    }
    const m = parsed.data;
    try {
      const outcome = await messageSpan(env.ORDER_IMPORTS_DLQ, msg, m, () => processDeadImportMessage(m, deps));
      console.log(JSON.stringify({ step: `dead import message ${outcome.kind}`, runsAs: SERVICES.importRecords.id, ...logFor(msg, m), ...outcome }));
      msg.ack();
    } catch (err) {
      // The DLQ has no DLQ of its own: after its own maxRetries the message
      // is gone, and the import stays running. This log line is the alert.
      console.error(JSON.stringify({ step: "dead import message will retry", ...logFor(msg, m), ...safeLogFields(err) }));
      msg.retry({ delaySeconds: retryDelay(msg.attempts) });
    }
  }
}
