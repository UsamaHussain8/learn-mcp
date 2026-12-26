import { DurableObject } from "cloudflare:workers";

// UserState: one Durable Object per signed-in user per company, named
// org:<orgId>:user:<userId> by tenantObjectName (src/tenant/names.ts) and
// reached only through userStateFor (src/state/user-state-stub.ts).
//
// It holds small, short-lived state that must be exactly right for one person:
// a draft order built over several tool calls (cleared by an alarm once it
// has sat unchanged for 24 hours), per-user rate limits, and
// (step 15) the person's own webhook subscriptions to events, with a note of
// what each has already been sent. It is NOT a business database: orders,
// customers, products and the events themselves stay in Neon, under row-level security. The draft holds names and
// quantities only, never prices: submit_draft prices it from the catalog.
//
// Why an object and not the Worker or KV: the /mcp handler is stateless (a
// fresh server per request, src/index.ts), and KV can be briefly out of date.
// All requests for one name reach this one object, which runs one piece of
// code at a time, so two calls can never both read a stale draft.
//
// Every method below uses only synchronous SQL (ctx.storage.sql), with no
// await in between, so a method runs start to finish before the next call
// gets in (the runtime's input gate), and its reply waits until the writes
// are saved (the output gate). The object never calls Neon itself: an await
// on the network would let other calls interleave mid-change.
//
// Storage is the object's own SQLite database (storage: "sqlite" in
// cloudflare.config.ts). Nothing is kept in instance fields between calls:
// the object hibernates when idle and its memory is reset.

/** At most this many lines in a draft, the same as create_order accepts. */
export const MAX_DRAFT_LINES = 50;
/** At most this many units of one product, the same as create_order accepts. */
export const MAX_LINE_QUANTITY = 10_000;

export type DraftLine = { product: string; quantity: number };

export type Draft = {
  // How submit_draft finds the customer again (the email or exact name the
  // user gave, already checked to match exactly one customer), and the name
  // to show. Both null until a customer is set.
  customer_lookup: string | null;
  customer: string | null;
  order_date: string | null; // YYYY-MM-DD, or null for "the day it's submitted"
  lines: DraftLine[]; // in the order they were first added
  // Goes up by one on every change, and never goes back (not even after a
  // clear), so a preview's version can only ever match the draft it priced.
  version: number;
  updated_at: string | null; // ISO time of the last change, null if empty
};

// What add_to_draft asks for. The tool has already checked the customer and
// products against the company's own data in Neon, and passes their real
// names here.
export type DraftChange = {
  customer?: { lookup: string; name: string };
  order_date?: string;
  lines?: DraftLine[]; // quantities to ADD to what the draft already has
};

// RPC can't carry an error's class across to the caller, so a problem the
// model can fix comes back as a value, and only real failures throw.
export type DraftResult = { ok: true; draft: Draft } | { ok: false; message: string };

// The answer to takeSlot: either the call may go ahead, or it may not,
// and when the oldest counted call leaves the window (so a slot frees up).
/** What is counted: each kind has its own limit (src/state/rate-limit.ts). */
export type RateKind = "write" | "search" | "request";

export type RateSlot =
  | { ok: true; remaining: number }
  | { ok: false; retryAfterSeconds: number; retryAt: string };

/** A draft unchanged for this long is cleared by the object's alarm. */
export const DRAFT_IDLE_MS = 24 * 60 * 60 * 1000;

/** The rate limits' window: the last 60 seconds, rolling (not clock minutes). */
export const RATE_WINDOW_MS = 60_000;

/** At most this many webhook subscriptions per person per company. */
export const MAX_SUBSCRIPTIONS = 10;
/** How long a delivery is remembered, as long as the outbox keeps the event (EVENT_RETENTION_DAYS). */
const DELIVERY_MEMORY_MS = 30 * 24 * 60 * 60 * 1000;

/** json is the SDK's whole record, secret included. Never log it. */
export type StoredSubscription = { id: string; name: string; createdAt: number; expiresAt: number; json: string };

export type DeliveryStart = { state: "no_subscription" } | { state: "already_sent" } | { state: "send"; json: string; webhookId: string };

export class UserState extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // Create the tables once per wake-up, before any call is let in.
    // blockConcurrencyWhile is for this kind of one-time setup only: on
    // every call it would make the object handle one request at a time.
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS meta (
          key   TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        -- The draft's header: one row at most (id is always 1).
        CREATE TABLE IF NOT EXISTS draft (
          id              INTEGER PRIMARY KEY CHECK (id = 1),
          customer_lookup TEXT,
          customer        TEXT,
          order_date      TEXT,
          updated_at      TEXT NOT NULL
        );
        -- One row per product. product_key is the lower-case name, so
        -- "Oak Office Desk" and "oak office desk" are the same line.
        CREATE TABLE IF NOT EXISTS draft_lines (
          product_key TEXT PRIMARY KEY,
          product     TEXT NOT NULL,
          quantity    INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND ${MAX_LINE_QUANTITY}),
          position    INTEGER NOT NULL
        );
        -- The rate limits: one row per call that was let through, with what
        -- kind it was and its time in milliseconds. Rows older than the window
        -- are deleted on the next check, so there are never more than the limits.
        CREATE TABLE IF NOT EXISTS rate_calls (
          id   INTEGER PRIMARY KEY AUTOINCREMENT,
          kind TEXT NOT NULL,
          at   INTEGER NOT NULL
        );
        -- Confirmations already used (step 16), so none works twice. A row
        -- is deleted once its confirmation would have expired anyway.
        CREATE TABLE IF NOT EXISTS used_confirmations (
          id         TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL
        );
        -- Webhook subscriptions to events (step 15). json holds the address
        -- and the signing secret, so it only ever leaves this object to
        -- check or send that subscription's own deliveries.
        CREATE TABLE IF NOT EXISTS event_subscriptions (
          id         TEXT PRIMARY KEY,
          name       TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          json       TEXT NOT NULL
        );
        -- One row per event per subscription: the ID its delivery carries on
        -- every try, and when it arrived (NULL while still trying).
        CREATE TABLE IF NOT EXISTS event_deliveries (
          subscription_id TEXT NOT NULL,
          event_id        TEXT NOT NULL,
          webhook_id      TEXT NOT NULL,
          started_at      INTEGER NOT NULL,
          sent_at         INTEGER,
          PRIMARY KEY (subscription_id, event_id)
        );
      `);
    });
  }

  // Who this object belongs to: the name it was created under, and when it was
  // first used. The tests use it to prove that two companies' users never
  // share an object.
  async describe(): Promise<{ name: string | null; firstUsedAt: string }> {
    // INSERT OR IGNORE keeps the first value.
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO meta (key, value) VALUES ('first_used_at', ?)", new Date().toISOString());
    const row = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'first_used_at'").one();
    // ctx.id.name is set because we always reach the object with getByName.
    return { name: this.ctx.id.name ?? null, firstUsedAt: row.value };
  }

  /** The current draft. An empty draft has no customer and no lines. */
  async viewDraft(): Promise<Draft> {
    return this.readDraft();
  }

  /**
   * Adds to the draft: sets the customer and date if given, and adds each
   * line's quantity to the same product's line (or starts a new line). All or
   * nothing: if any line would break a limit, nothing changes.
   */
  async addToDraft(change: DraftChange): Promise<DraftResult> {
    const current = this.readDraft();

    // Work out the new quantities first, and check every limit, before writing.
    const byKey = new Map(current.lines.map((l) => [l.product.toLowerCase(), l]));
    const updates: { key: string; product: string; quantity: number }[] = [];
    for (const line of change.lines ?? []) {
      const key = line.product.toLowerCase();
      const quantity = (byKey.get(key)?.quantity ?? 0) + line.quantity;
      if (quantity > MAX_LINE_QUANTITY) {
        return { ok: false, message: `That would make ${quantity} of "${line.product}", over the ${MAX_LINE_QUANTITY} limit for one line. Nothing was changed.` };
      }
      updates.push({ key, product: line.product, quantity });
    }
    const newProducts = new Set(updates.map((u) => u.key).filter((k) => !byKey.has(k)));
    if (current.lines.length + newProducts.size > MAX_DRAFT_LINES) {
      return { ok: false, message: `A draft holds at most ${MAX_DRAFT_LINES} different products. Submit or clear this one first. Nothing was changed.` };
    }

    // One transaction: either every change lands, or none does.
    this.ctx.storage.transactionSync(() => {
      const now = new Date().toISOString();
      this.ctx.storage.sql.exec(
        `INSERT INTO draft (id, customer_lookup, customer, order_date, updated_at) VALUES (1, ?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           customer_lookup = coalesce(excluded.customer_lookup, draft.customer_lookup),
           customer        = coalesce(excluded.customer, draft.customer),
           order_date      = coalesce(excluded.order_date, draft.order_date),
           updated_at      = excluded.updated_at`,
        change.customer?.lookup ?? null,
        change.customer?.name ?? null,
        change.order_date ?? null,
        now,
      );
      let position = current.lines.length;
      for (const u of updates) {
        this.ctx.storage.sql.exec(
          `INSERT INTO draft_lines (product_key, product, quantity, position) VALUES (?, ?, ?, ?)
           ON CONFLICT (product_key) DO UPDATE SET quantity = excluded.quantity`,
          u.key,
          u.product,
          u.quantity,
          byKey.has(u.key) ? 0 : position++, // ignored for an existing line, which keeps its place
        );
      }
      this.bumpVersion();
    });
    const draft = this.readDraft();
    // (Re)start the 24-hour clock: every change moves the alarm to a day
    // after it. An object has one alarm, and setting it replaces the old one.
    // Awaiting a storage call keeps the input gate shut, so no other call
    // runs in between.
    await this.ctx.storage.setAlarm(Date.parse(draft.updated_at!) + DRAFT_IDLE_MS);
    return { ok: true, draft };
  }

  /**
   * Empties the draft. With expectedVersion (submit_draft after saving the
   * order), it only clears if the draft is still exactly the one that was
   * saved: lines added in the meantime are kept, never thrown away.
   */
  async clearDraft(expectedVersion?: number): Promise<{ cleared: boolean; version: number }> {
    const version = this.currentVersion();
    if (expectedVersion !== undefined && expectedVersion !== version) return { cleared: false, version };
    const hasDraft = this.ctx.storage.sql.exec("SELECT 1 FROM draft").toArray().length > 0;
    if (!hasDraft) return { cleared: true, version }; // already empty: nothing to change
    this.emptyDraft();
    // No draft, so nothing for the alarm to do.
    await this.ctx.storage.deleteAlarm();
    return { cleared: true, version: this.currentVersion() };
  }

  /**
   * The alarm: Cloudflare calls this at the time set by setAlarm, waking the
   * object if it was evicted (the constructor runs first, as for any call).
   * It clears a draft that has sat unchanged for DRAFT_IDLE_MS.
   *
   * It decides from what is stored, not from the fact that it fired: alarms
   * are delivered at least once, and can come late or (after a change that
   * raced the alarm) early. So it re-reads the draft, and if it was changed
   * less than 24 hours ago, it sets the alarm again for the right time. If it
   * throws, Cloudflare retries it with backoff; this one only runs synchronous
   * SQL, so running it twice is harmless.
   *
   * It touches only this object's own storage: no Neon, no orders, no other
   * user. So it needs no tenant re-check: there is nothing it could do with
   * someone else's authority.
   */
  async alarm(info?: AlarmInvocationInfo): Promise<void> {
    const draft = this.readDraft();
    if (draft.updated_at === null) return; // no draft: nothing to clear
    const due = Date.parse(draft.updated_at) + DRAFT_IDLE_MS;
    if (due > Date.now()) {
      await this.ctx.storage.setAlarm(due); // changed since: check again later
      return;
    }
    this.emptyDraft();
    // ctx.id.name is org:<orgId>:user:<userId>, so the log says whose draft it
    // was without any of its contents (customer names stay out of logs).
    console.log(
      JSON.stringify({ event: "draft_expired", object: this.ctx.id.name, lines: draft.lines.length, retryCount: info?.retryCount ?? 0 }),
    );
  }

  // Deletes the draft and moves its version on, in one transaction.
  private emptyDraft(): void {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM draft_lines");
      this.ctx.storage.sql.exec("DELETE FROM draft");
      this.bumpVersion();
    });
  }

  private currentVersion(): number {
    const rows = this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'draft_version'").toArray();
    return rows.length ? Number(rows[0]!.value) : 0;
  }

  private bumpVersion(): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO meta (key, value) VALUES ('draft_version', '1')
       ON CONFLICT (key) DO UPDATE SET value = CAST(CAST(meta.value AS INTEGER) + 1 AS TEXT)`,
    );
  }

  /**
   * A rate limit: lets a call through if fewer than `limit` calls of its kind
   * were let through in the last minute, and counts it. A refused call
   * is not counted, so waiting is always enough to get going again.
   *
   * A rolling window (the last 60 seconds from now) rather than a counter per
   * clock minute: with a counter, 20 calls at 12:00:59 and 20 more at
   * 12:01:00 would be 40 in two seconds. All of it is synchronous SQL, so two
   * calls at once can't both take the last slot.
   */
  async takeSlot(kind: RateKind, limit: number): Promise<RateSlot> {
    const now = Date.now();
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM rate_calls WHERE at <= ?", now - RATE_WINDOW_MS);
    const { n, oldest } = sql.exec<{ n: number; oldest: number | null }>("SELECT count(*) AS n, min(at) AS oldest FROM rate_calls WHERE kind = ?", kind).one();
    if (n >= limit) {
      // A slot frees up when the oldest counted call is a full window old.
      // (With n >= limit there is always an oldest row; ?? now is for the types.)
      const freeAt = (oldest ?? now) + RATE_WINDOW_MS;
      return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((freeAt - now) / 1000)), retryAt: new Date(freeAt).toISOString() };
    }
    sql.exec("INSERT INTO rate_calls (kind, at) VALUES (?, ?)", kind, now);
    return { ok: true, remaining: limit - n - 1 };
  }

  /**
   * Uses up a confirmation (src/confirm/confirm.ts): true the first time, false
   * ever after. Remembered for as long as the confirmation could still be valid.
   */
  async useConfirmation(id: string, validForSeconds: number): Promise<boolean> {
    const now = Date.now();
    this.ctx.storage.sql.exec("DELETE FROM used_confirmations WHERE expires_at < ?", now);
    // A few seconds over, so it is never forgotten while the seal still holds.
    const expiresAt = now + validForSeconds * 1000 + 5_000;
    return this.ctx.storage.sql.exec("INSERT OR IGNORE INTO used_confirmations (id, expires_at) VALUES (?, ?)", id, expiresAt).rowsWritten > 0;
  }

  // --- Webhook subscriptions to events (step 15, src/events/) ----------------

  /** Saves a new subscription or renews an existing one. False if the person already has the most allowed. */
  async putSubscription(sub: StoredSubscription): Promise<boolean> {
    this.dropExpired();
    const sql = this.ctx.storage.sql;
    const existing = sql.exec<{ created_at: number }>("SELECT created_at FROM event_subscriptions WHERE id = ?", sub.id).toArray()[0];
    if (!existing && sql.exec<{ n: number }>("SELECT count(*) AS n FROM event_subscriptions").one().n >= MAX_SUBSCRIPTIONS) return false;
    sql.exec(
      `INSERT INTO event_subscriptions (id, name, created_at, expires_at, json) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET created_at = excluded.created_at, expires_at = excluded.expires_at, json = excluded.json`,
      sub.id, sub.name, sub.createdAt, sub.expiresAt, sub.json,
    );
    return true;
  }

  async getSubscription(id: string): Promise<string | null> {
    this.dropExpired();
    return this.ctx.storage.sql.exec<{ json: string }>("SELECT json FROM event_subscriptions WHERE id = ?", id).toArray()[0]?.json ?? null;
  }

  async deleteSubscription(id: string): Promise<boolean> {
    // Its deliveries go too: subscribing again with an old cursor asks for those events again.
    this.ctx.storage.sql.exec("DELETE FROM event_deliveries WHERE subscription_id = ?", id);
    return this.ctx.storage.sql.exec("DELETE FROM event_subscriptions WHERE id = ?", id).rowsWritten > 0;
  }

  /** What is subscribed to, for finding who to tell: no address and no secret. */
  async listSubscriptions(): Promise<{ id: string; name: string }[]> {
    this.dropExpired();
    return this.ctx.storage.sql.exec<{ id: string; name: string }>("SELECT id, name FROM event_subscriptions ORDER BY created_at, id").toArray();
  }

  /** Forgets every subscription: the person is no longer in the company. */
  async dropSubscriptions(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM event_deliveries");
    this.ctx.storage.sql.exec("DELETE FROM event_subscriptions");
  }

  /**
   * Called right before a delivery. The first call for an event keeps the
   * webhookId it brought, and every later one gets that same ID back, so a
   * retry or a repeated message can't look like a new delivery.
   */
  async beginDelivery(subscriptionId: string, eventId: string, webhookId: string): Promise<DeliveryStart> {
    this.dropExpired();
    const sql = this.ctx.storage.sql;
    const sub = sql.exec<{ json: string }>("SELECT json FROM event_subscriptions WHERE id = ?", subscriptionId).toArray()[0];
    if (!sub) return { state: "no_subscription" };
    const now = Date.now();
    sql.exec("DELETE FROM event_deliveries WHERE started_at < ?", now - DELIVERY_MEMORY_MS);
    sql.exec("INSERT OR IGNORE INTO event_deliveries (subscription_id, event_id, webhook_id, started_at) VALUES (?, ?, ?, ?)", subscriptionId, eventId, webhookId, now);
    const row = sql
      .exec<{ webhook_id: string; sent_at: number | null }>("SELECT webhook_id, sent_at FROM event_deliveries WHERE subscription_id = ? AND event_id = ?", subscriptionId, eventId)
      .one();
    return row.sent_at === null ? { state: "send", json: sub.json, webhookId: row.webhook_id } : { state: "already_sent" };
  }

  /** Called after the receiver accepted it. */
  async finishDelivery(subscriptionId: string, eventId: string): Promise<void> {
    this.ctx.storage.sql.exec("UPDATE event_deliveries SET sent_at = ? WHERE subscription_id = ? AND event_id = ?", Date.now(), subscriptionId, eventId);
  }

  // Subscriptions the client stopped renewing end here, with their secrets.
  private dropExpired(): void {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM event_subscriptions WHERE expires_at <= ?", Date.now());
    sql.exec("DELETE FROM event_deliveries WHERE subscription_id NOT IN (SELECT id FROM event_subscriptions)");
  }

  private readDraft(): Draft {
    const head = this.ctx.storage.sql
      .exec<{ customer_lookup: string | null; customer: string | null; order_date: string | null; updated_at: string }>(
        "SELECT customer_lookup, customer, order_date, updated_at FROM draft WHERE id = 1",
      )
      .toArray()[0];
    const lines = this.ctx.storage.sql
      .exec<DraftLine>("SELECT product, quantity FROM draft_lines ORDER BY position, product_key")
      .toArray()
      .map((l) => ({ product: l.product, quantity: l.quantity }));
    return {
      customer_lookup: head?.customer_lookup ?? null,
      customer: head?.customer ?? null,
      order_date: head?.order_date ?? null,
      lines,
      version: this.currentVersion(),
      updated_at: head?.updated_at ?? null,
    };
  }
}
