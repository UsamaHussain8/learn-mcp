import { env } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { withTenant } from "../src/db/tenant";
import { addMember, company, DARBAR, DESK, type Person, SECRET } from "./events/helpers";
import { callConfirmed, callTool, modernRpc, type ToolResult } from "./mcp";
import { connectToCompany, signUpAndConnect } from "./oauth";
import { MARK_EMAIL, MARK_NAME, mentionsB } from "./two-companies";

// Whole jobs over /mcp as real signed-in users: an order, a bulk import that
// goes through the real local queue, and a report made by the real local
// Workflow. Nothing here calls a handler directly, so these also catch parts
// that work alone but aren't connected to each other.
//
// - a and b: two users in two companies in the shared database, working at the
//   same time. Company B's names are marked, so any that reach A stand out.
// - big: a user in a company with a database of its own (the dedicated tier).
// - colleague: a second user in A's own company, for what is personal.

const YEAR = 2001; // a year with no sample orders, so every total here is this file's own

type Work = { event: Record<string, unknown>; orderId: number; importId: string; reportId: string; import: ToolResult; report: ToolResult };
type Doing = { customer: string; product: string; ordered: number; imported: number };

const ask = async (who: Person, name: string, args: Record<string, unknown> = {}) => (await callTool(name, args, 1, who.accessToken)).result;
const act = async (who: Person, name: string, args: Record<string, unknown>) => {
  const { result } = await callConfirmed(name, args, 1, who.accessToken);
  expect(result.isError, `${name}: ${result.content[0]?.text}`).toBeFalsy();
  return result.structuredContent!;
};

/** Asks a status tool until `done`, as a client would. */
async function until(who: Person, tool: string, args: Record<string, unknown>, done: (s: Record<string, unknown>) => unknown): Promise<ToolResult> {
  let last: ToolResult | undefined;
  for (let i = 0; i < 80; i++) {
    last = await ask(who, tool, args);
    if (last.structuredContent && done(last.structuredContent)) return last;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${tool} didn't get there in time: ${last?.content[0]?.text}`);
}

/** One user's morning: an order, an import with one good and one bad line, then a report on both orders. */
async function work(who: Person, d: Doing): Promise<Work> {
  const order = await act(who, "create_order", { customer: d.customer, lines: [{ product: d.product, quantity: d.ordered }], order_date: `${YEAR}-02-10` });
  const csv = [
    "order_ref,order_date,customer,product,quantity",
    `GOOD,${YEAR}-03-10,${d.customer},${d.product},${d.imported}`,
    `BAD,${YEAR}-03-11,${d.customer},No Such Product,1`,
  ].join("\n");
  const importId = (await act(who, "bulk_import_orders", { csv })).import_id as string;
  const imported = await until(who, "get_import_status", { import_id: importId }, (s) => s.finished);
  const reportId = (await act(who, "start_sales_report", { year: YEAR })).report_id as string;
  const report = await until(who, "get_report_status", { report_id: reportId }, (s) => s.awaiting_approval || s.finished);
  const events = (await ask(who, "list_recent_events", { name: "order.created" })).structuredContent!.events as { data: Record<string, unknown> }[];
  return { event: events.find((e) => e.data.order_id === order.order_id)!, orderId: order.order_id as number, importId, reportId, import: imported, report };
}

let a: Person;
let b: Person;
let big: Person;
let colleague: Person;
let done: { a: Work; b: Work; big: Work };

beforeAll(async () => {
  a = await company("User in company A");
  b = await company("User in company B");
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: b.orgId }, async (db) => {
    await db.query("UPDATE customers SET name = $2 || name, email = $3 || email WHERE org_id = $1", [b.orgId, MARK_NAME, MARK_EMAIL]);
    await db.query("UPDATE products SET name = $2 || name WHERE org_id = $1", [b.orgId, MARK_NAME]);
  });

  // A company on the dedicated tier: its route in the shared database, its data only in its own.
  const signedIn = await signUpAndConnect("User in the big company");
  big = { ...signedIn, orgId: signedIn.claims.org_id as string, userId: signedIn.claims.sub as string };
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: big.orgId }, (db) =>
    db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [big.orgId]),
  );
  await withDb(env.TEST_OWNER_DEDICATED_DATABASE_URL, (db) => copyDemoCompany(db, big.orgId));

  // A second person in A's company, signed in to that company. An admin, as A
  // is, so what is refused below is refused for being someone else's, not for a role.
  const person = await signUpAndConnect("A's colleague");
  const userId = person.claims.sub as string;
  await addMember(a.orgId, userId, "admin");
  const { email } = (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())!;
  colleague = { ...(await connectToCompany(email, a.orgId)), orgId: a.orgId, userId };

  // All three at the same time, each with its own numbers.
  const [wa, wb, wbig] = await Promise.all([
    work(a, { customer: DARBAR, product: DESK, ordered: 3, imported: 2 }),
    work(b, { customer: MARK_EMAIL + DARBAR, product: MARK_NAME + DESK, ordered: 4, imported: 7 }),
    work(big, { customer: DARBAR, product: DESK, ordered: 1, imported: 12 }),
  ]);
  done = { a: wa, b: wb, big: wbig };
}, 300_000);
afterEach(() => vi.restoreAllMocks());

const people = { a: () => a, b: () => b, big: () => big };

describe.each([
  ["a", 5],
  ["b", 11],
  ["big", 13],
] as const)("the work of user %s, done beside the others'", (key, units) => {
  it("imports the good line through the queue and explains the bad one", () => {
    expect(done[key].import.structuredContent).toMatchObject({ status: "finished", rows_done: 1, rows_failed: 1, rows_pending: 0 });
    expect(done[key].import.structuredContent!.failed_lines).toEqual([{ row: 3, reason: expect.stringContaining("No Such Product") }]);
  });

  it("gets a report that adds up only its own two orders", () => {
    expect(done[key].report.structuredContent).toMatchObject({ report_id: done[key].reportId, awaiting_approval: true, summary: { orders: 2, units } });
  });

  it("hears about its own order", () => {
    expect(done[key].event).toMatchObject({ name: "order.created", data: { order_id: done[key].orderId, order_date: `${YEAR}-02-10` } });
  });
});

describe("one company's user can't see another's", () => {
  it("import, whichever of the two asks", async () => {
    for (const [who, theirs] of [[a, done.b], [b, done.a], [a, done.big], [big, done.a]] as const) {
      const result = await ask(who, "get_import_status", { import_id: theirs.importId });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`No import ${theirs.importId} was found`);
    }
  });

  it("report, whichever of the two asks, nor approve it", async () => {
    for (const [who, theirs] of [[a, done.b], [b, done.a], [a, done.big], [big, done.a]] as const) {
      const result = await ask(who, "get_report_status", { report_id: theirs.reportId });
      expect(result.isError).toBe(true);
      expect(result.content[0]!.text).toContain(`No report ${theirs.reportId} was found`);
      expect((await ask(who, "approve_report", { report_id: theirs.reportId })).isError).toBe(true);
    }
    // Still waiting for its own company's admin.
    expect((await ask(b, "get_report_status", { report_id: done.b.reportId })).structuredContent).toMatchObject({ awaiting_approval: true });
  });

  it("orders and events: A's lists hold A's two orders and nothing of B's", async () => {
    const orders = await ask(a, "list_orders", { from: `${YEAR}-01-01`, to: `${YEAR}-12-31` });
    expect(orders.structuredContent!.orders).toHaveLength(2);
    const events = await ask(a, "list_recent_events", { limit: 50 });
    expect(events.structuredContent!.events).toHaveLength(1);
    for (const result of [orders, events, done.a.import, done.a.report]) expect(mentionsB(result)).toBe(false);
    // The mark is there to be found: B sees it in its own list.
    expect(mentionsB(await ask(b, "list_orders", { from: `${YEAR}-01-01`, to: `${YEAR}-12-31` }))).toBe(true);
  });
});

describe("a company with its own database", () => {
  // Everything the order, the import, the report and their events write.
  const TABLES = ["orders", "order_items", "imports", "import_rows", "event_outbox", "report_runs", "sales_reports", "audit_log"];
  const count = (url: string, orgId: string) =>
    withTenant(url, { orgId }, async (db) => {
      const counts: Record<string, number> = {};
      for (const t of TABLES) counts[t] = (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${t} WHERE org_id = $1`, [orgId])).rows[0]!.n;
      return counts;
    });

  it("has all of its background work there, and none of it in the shared one", async () => {
    const own = await count(env.TEST_OWNER_DEDICATED_DATABASE_URL, big.orgId);
    for (const t of TABLES) expect(own[t], t).toBeGreaterThan(0);
    expect(await count(env.TEST_OWNER_DATABASE_URL, big.orgId)).toEqual(Object.fromEntries(TABLES.map((t) => [t, 0])));
    // And the other way round: a shared-tier company leaves nothing there.
    expect(await count(env.TEST_OWNER_DEDICATED_DATABASE_URL, a.orgId)).toEqual(Object.fromEntries(TABLES.map((t) => [t, 0])));
  });
});

describe("two users in the same company", () => {
  it("share the company's orders", async () => {
    const orders = (await ask(colleague, "list_orders", { from: `${YEAR}-01-01`, to: `${YEAR}-12-31` })).structuredContent!.orders as { order_id: number }[];
    expect(orders.map((o) => o.order_id)).toContain(done.a.orderId);
  });

  it("keep their drafts apart: neither sees, changes or clears the other's", async () => {
    await act(a, "add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 2 }] });
    expect((await ask(colleague, "view_draft")).structuredContent).toMatchObject({ customer: null, lines: [], units: 0 });

    await act(colleague, "add_to_draft", { lines: [{ product: "LED Desk Lamp", quantity: 9 }] });
    expect((await ask(a, "view_draft")).structuredContent!.lines).toEqual([{ product: DESK, quantity: 2 }]);

    await act(colleague, "clear_draft", {});
    expect((await ask(colleague, "view_draft")).structuredContent).toMatchObject({ units: 0 });
    expect((await ask(a, "view_draft")).structuredContent).toMatchObject({ units: 2 });
  });

  it("can't open each other's imports or reports", async () => {
    expect((await ask(colleague, "get_import_status", { import_id: done.a.importId })).content[0]!.text).toContain("No import");
    expect((await ask(colleague, "get_import_status")).content[0]!.text).toContain("You haven't started any");
    expect((await ask(colleague, "get_report_status", { report_id: done.a.reportId })).content[0]!.text).toContain("No report");
  });

  it("can't end each other's event subscriptions", async () => {
    // Stands in for the internet: DNS answers, and the address echoes the handshake.
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Answer: url.includes("type=AAAA") ? [] : [{ type: 1, data: "172.66.147.243" }] });
      if (!url.startsWith("https://hooks.")) return real(input, init);
      return Response.json({ challenge: (JSON.parse(String(init!.body)) as { challenge: string }).challenge });
    });
    const url = "https://hooks.stockroom-client.com/two-users";
    const same = { name: "order.created", arguments: {}, delivery: { url } };
    const started = await modernRpc("events/subscribe", { name: "order.created", arguments: {}, cursor: null, delivery: { mode: "webhook", url, secret: SECRET } }, a.accessToken);
    expect(started.error).toBeUndefined();
    expect((await modernRpc("events/unsubscribe", same, colleague.accessToken)).error).toBeDefined();
    // A's was still there to end.
    expect((await modernRpc("events/unsubscribe", same, a.accessToken)).error).toBeUndefined();
  });
});
