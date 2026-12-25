import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { forTenant } from "../../src/db/for-tenant";
import { withTenant } from "../../src/db/tenant";
import { markPublished, readEventsAfter } from "../../src/events/outbox";
import { processImportMessage } from "../../src/imports/consumer";
import { recordImport } from "../../src/imports/store";
import { callTool } from "../mcp";
import { company, DARBAR, DESK, outbox, type Person, saveOrder, setTarget } from "./helpers";

// The outbox: an event is saved if, and only if, its order is.

let a: Person;
let price: number;
const asConnector = <T>(orgId: string, work: Parameters<typeof forTenant<T>>[1]) => forTenant({ orgId, database: "HYPERDRIVE" }, work);

beforeAll(async () => {
  a = await company("Outbox company");
  price = (await saveOrder(a, { outcome: "rollback" })).total;
});

describe("order.created", () => {
  it("is saved with a confirmed create_order, with its envelope, and not with a preview", async () => {
    const args = { customer: DARBAR, lines: [{ product: DESK, quantity: 2 }], order_date: "2026-11-03" };
    const before = (await outbox(a.orgId)).length;
    expect((await callTool("create_order", args, 1, a.accessToken)).result.structuredContent!.status).toBe("preview");
    expect(await outbox(a.orgId)).toHaveLength(before);

    const { result } = await callTool("create_order", { ...args, confirmed: true }, 2, a.accessToken);
    const rows = await outbox(a.orgId);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)).toMatchObject({
      name: "order.created",
      user_id: a.userId,
      payload: { order_id: result.structuredContent!.order_id, order_date: "2026-11-03", customer: "Data Darbar Stores", total: price * 2, currency: "PKR" },
    });
    expect(rows.at(-1)!.request_id).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("is saved with a submitted draft too", async () => {
    await callTool("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }], order_date: "2026-11-04" }, 1, a.accessToken);
    const preview = await callTool("submit_draft", {}, 2, a.accessToken);
    const before = (await outbox(a.orgId)).length;
    const done = await callTool("submit_draft", { confirmed: true, draft_version: preview.result.structuredContent!.draft_version }, 3, a.accessToken);
    expect(done.result.structuredContent!.status).toBe("created");
    const rows = await outbox(a.orgId);
    expect(rows).toHaveLength(before + 1);
    expect(rows.at(-1)!.payload.order_id).toBe(done.result.structuredContent!.order_id);
  });

  it("disappears with an order that fails after its event was written", async () => {
    const before = (await outbox(a.orgId)).length;
    const failing = asConnector(a.orgId, async (db) => {
      const { createOrder } = await import("../../src/sales/create-order");
      const { recordOrderEvents } = await import("../../src/events/outbox");
      const order = await createOrder(db, a.orgId, { customer: DARBAR, orderDate: "2026-11-05", lines: [{ product: DESK, quantity: 1 }] });
      expect(await recordOrderEvents(db, { orgId: a.orgId, userId: a.userId, requestId: "r" }, order, { announceOrder: true })).toBe(1);
      throw new Error("something later in the transaction failed");
    });
    await expect(failing).rejects.toThrow("something later");
    expect(await outbox(a.orgId)).toHaveLength(before);
  });

  it("numbers events 1, 2, 3 with no gap when orders are saved at the same moment", async () => {
    const c = await company("Busy company");
    await Promise.all([1, 2, 3, 4].map(() => saveOrder(c)));
    expect((await outbox(c.orgId)).map((r) => r.seq)).toEqual([1, 2, 3, 4]);
  });
});

describe("sales.threshold_reached", () => {
  // March 2031 has no sample orders, so its sales are only what a test adds.
  const thresholds = async (orgId: string) => (await outbox(orgId)).filter((r) => r.name === "sales.threshold_reached").map((r) => r.payload);

  it("is saved by the order that takes the month to the target, and only by that one", async () => {
    const c = await company("Target company");
    await setTarget(c.orgId, price * 3);
    await saveOrder(c, { date: "2031-03-01", quantity: 2 });
    await saveOrder(c, { date: "2031-04-01", quantity: 2 }); // another month doesn't count towards March
    expect(await thresholds(c.orgId)).toEqual([]);
    await saveOrder(c, { date: "2031-03-31", quantity: 1 }); // exactly the target
    expect(await thresholds(c.orgId)).toEqual([{ month: "2031-03", total: price * 3, threshold: price * 3, currency: "PKR" }]);
    await saveOrder(c, { date: "2031-03-15", quantity: 5 });
    expect(await thresholds(c.orgId)).toHaveLength(1);
  });

  it("is saved once when two orders that each reach it arrive together", async () => {
    const c = await company("Racing company");
    await setTarget(c.orgId, price * 2);
    await Promise.all([saveOrder(c, { date: "2031-03-02", quantity: 2 }), saveOrder(c, { date: "2031-03-02", quantity: 2 })]);
    expect(await thresholds(c.orgId)).toHaveLength(1);
  });

  it("isn't used up by an order that was rolled back", async () => {
    const c = await company("Rolled back company");
    await setTarget(c.orgId, price * 2);
    await saveOrder(c, { date: "2031-03-02", quantity: 2, outcome: "rollback" });
    expect(await thresholds(c.orgId)).toEqual([]);
    await saveOrder(c, { date: "2031-03-02", quantity: 2 });
    expect(await thresholds(c.orgId)).toHaveLength(1);
  });

  it("can be reached again when the target is raised, but not for a month already past it", async () => {
    const c = await company("Raised company");
    await saveOrder(c, { date: "2031-03-02", quantity: 2 });
    expect(await thresholds(c.orgId)).toEqual([]); // no target set
    await setTarget(c.orgId, price);
    await saveOrder(c, { date: "2031-03-03", quantity: 1 });
    expect(await thresholds(c.orgId)).toEqual([]); // the month was past it before this order
    await setTarget(c.orgId, price * 4);
    await saveOrder(c, { date: "2031-03-04", quantity: 1 });
    expect((await thresholds(c.orgId)).map((p) => p.threshold)).toEqual([price * 4]);
  });

  it("counts imported orders, which announce no order.created of their own", async () => {
    const c = await company("Importing company");
    await setTarget(c.orgId, price * 3);
    const importId = crypto.randomUUID();
    await asConnector(c.orgId, (db) => recordImport(db, c.orgId, { importId, startedBy: c.userId, rowsTotal: 2, messagesTotal: 1 }));
    const row = (n: number, ref: string) => ({ row: n, values: [ref, "2001-03-01", DARBAR, DESK, "2"] });
    const outcome = await processImportMessage({ tenant: { orgId: c.orgId, userId: c.userId, requestId: "import-request" }, importId, part: 1, rows: [row(2, "A"), row(3, "B")] });
    expect(outcome).toMatchObject({ kind: "saved", done: 2 });
    const rows = await outbox(c.orgId);
    expect(rows.map((r) => [r.name, r.request_id])).toEqual([["sales.threshold_reached", "import-request"]]);
  });
});

describe("reading the outbox", () => {
  it("pages from a cursor, starts from now without one, and says when a cursor is unknown or too old", async () => {
    const c = await company("Reading company");
    for (let i = 0; i < 3; i++) await saveOrder(c);
    const read = (cursor: string | null, limit = 100) => asConnector(c.orgId, (db) => readEventsAfter(db, c.orgId, "order.created", cursor, limit));

    expect(await read(null)).toEqual({ events: [], cursor: "3", truncated: false, hasMore: false });
    const first = await read("0", 2);
    expect(first).toMatchObject({ cursor: "2", hasMore: true, truncated: false });
    expect((await read(first.cursor)).events.map((e) => e.seq)).toEqual([3]);
    for (const unknown of ["99", "-1", "abc", "1; DROP TABLE orders"]) {
      expect(await read(unknown)).toEqual({ events: [], cursor: "3", truncated: true, hasMore: false });
    }

    // Age every event past 30 days: published ones are cleared, but never the newest.
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: c.orgId }, (db) => db.query("UPDATE event_outbox SET created_at = now() - interval '31 days' WHERE org_id = $1", [c.orgId]));
    await asConnector(c.orgId, (db) => markPublished(db, c.orgId, [1, 3]));
    expect((await outbox(c.orgId)).map((r) => r.seq)).toEqual([2, 3]); // 2 was never published, so it waits
    expect((await read("0")).truncated).toBe(true);
    await saveOrder(c);
    expect((await outbox(c.orgId)).at(-1)!.seq).toBe(4);
  });

  it("lets the Worker's role mark an event published but never rewrite it", async () => {
    await expect(asConnector(a.orgId, (db) => db.query("UPDATE event_outbox SET payload = '{}'"))).rejects.toThrow(/permission denied/);
    await expect(asConnector(a.orgId, (db) => db.query("DELETE FROM sales_targets_reached"))).rejects.toThrow(/permission denied/);
  });
});
