import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import type { OrdersPage, ReportParams } from "../../src/reports/params";
import { checkAccess, defaultReportDeps, endRun, measureReport, publishReport, readOrdersPage, ReportRefused, saveReport } from "../../src/reports/steps";
import { recordRun } from "../../src/reports/store";
import { computeTotals } from "../../src/reports/totals";
import { type SignedIn, signUpAndConnect } from "../oauth";

// The generate_sales_report Workflow's steps (step 13), called directly, and
// called again, the way the Workflow engine retries or replays a step. Each
// step must give the same result, and leave the database the same, however
// many times it runs.

const owner = <T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

let alice: SignedIn;
let orgId: string;
let year: number;
let other: SignedIn;
// A page size that splits the year into about four pages: more than one, but
// few enough that the test isn't slowed by one database round trip per page.
let small: number;

const paramsFor = (who: SignedIn, y = year, reportId: string = crypto.randomUUID()): ReportParams => ({
  tenant: { orgId: who.claims.org_id as string, userId: who.claims.sub as string, requestId: crypto.randomUUID() },
  reportId,
  year: y,
});

/** Params for a run recorded as start_sales_report records it, before the Workflow starts. */
async function run(who: SignedIn, y = year): Promise<ReportParams> {
  const p = paramsFor(who, y);
  await owner(p.tenant.orgId, (db) => recordRun(db, p.tenant.orgId, { reportId: p.reportId, requestedBy: p.tenant.userId, year: y }));
  return p;
}

/** Reads every page, as the Workflow's loop does. */
async function readAll(p: ReportParams, limit: number): Promise<OrdersPage[]> {
  const pages: OrdersPage[] = [];
  let after = null;
  for (;;) {
    const page = await readOrdersPage(p, after, defaultReportDeps(), limit);
    pages.push(page);
    if (!page.next) return pages;
    after = page.next;
  }
}

/** The oracle: the year's totals worked out by Postgres as the owner, without the report code. */
async function sqlTotals(org: string, y: number) {
  return owner(org, async (db) => {
    const { rows } = await db.query<{ lines: number; orders: number; units: number; cents: string }>(
      `SELECT count(*)::int AS lines, count(DISTINCT oi.order_id)::int AS orders, coalesce(sum(oi.quantity), 0)::int AS units,
              coalesce(sum(round(oi.quantity * oi.unit_price * 100)), 0)::bigint::text AS cents
       FROM order_items oi JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       WHERE oi.org_id = $1 AND extract(year FROM o.order_date) = $2`,
      [org, y],
    );
    return rows[0]!;
  });
}

beforeAll(async () => {
  alice = await signUpAndConnect("Report owner");
  orgId = alice.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
  // The demo company's busiest year, so the test doesn't depend on which year the demo data is in.
  year = await owner(orgId, async (db) =>
    (
      await db.query<{ y: number }>(
        "SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1",
        [orgId],
      )
    ).rows[0]!.y,
  );
  small = Math.max(Math.ceil((await sqlTotals(orgId, year)).lines / 4), 1);
  // A second company with no orders at all.
  other = await signUpAndConnect("Other company");
});

describe("check access", () => {
  it("refuses a run that wasn't recorded for this person in this company", async () => {
    await expect(checkAccess(paramsFor(alice))).rejects.toBeInstanceOf(ReportRefused);
    const mine = await run(alice);
    const asSomeoneElse = { ...mine, tenant: { ...mine.tenant, userId: other.claims.sub as string } };
    await expect(checkAccess(asSomeoneElse, { ...defaultReportDeps(), lookupRole: async () => "member" as const })).rejects.toBeInstanceOf(ReportRefused);
  });

  it("lets a current member through, and refuses someone who has left the company", async () => {
    await expect(checkAccess(await run(alice))).resolves.toEqual({ role: "admin" });
    const gone = { ...defaultReportDeps(), lookupRole: async () => null };
    await expect(checkAccess((await run(alice)), gone)).rejects.toBeInstanceOf(ReportRefused);
  });
});

describe("read orders page N", () => {
  it("reads every line of the year exactly once across small pages", async () => {
    const pages = await readAll(await run(alice), small);
    const expected = await sqlTotals(orgId, year);
    expect(expected.lines).toBeGreaterThan(small); // more than one page, or the test proves nothing
    const keys = pages.flatMap((p) => p.lines.map((l) => `${l.o}:${l.p}`));
    expect(keys.length).toBe(expected.lines);
    expect(new Set(keys).size).toBe(keys.length);
    expect(pages.at(-1)!.next).toBeNull();
  });

  it("returns the same page when it runs again from the same cursor", async () => {
    const p = await run(alice);
    const first = await readOrdersPage(p, null, defaultReportDeps(), small);
    const again = await readOrdersPage(p, null, defaultReportDeps(), small);
    expect(again).toEqual(first);
    const second = await readOrdersPage(p, first.next, defaultReportDeps(), small);
    expect(await readOrdersPage(p, first.next, defaultReportDeps(), small)).toEqual(second);
  });

  it("reads no further page once the person has been removed, and says why", async () => {
    const leaver = await signUpAndConnect("Report leaver");
    const org = leaver.claims.org_id as string;
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, org));
    const p = await run(leaver);
    const first = await readOrdersPage(p, null, defaultReportDeps(), small);
    expect(first.next).not.toBeNull(); // there is more to read
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(leaver.claims.sub, org).run();
    await expect(readOrdersPage(p, first.next, defaultReportDeps(), small)).rejects.toThrow(/no longer a member of the company/);
    await expect(measureReport(p)).rejects.toBeInstanceOf(ReportRefused);
    // The ending is written by the service, because this person may do nothing here any more.
    await endRun(p, "refused", "Stopped: the person left.");
    const { rows } = await owner(org, (db) => db.query("SELECT outcome, size FROM report_runs WHERE org_id = $1 AND report_id = $2", [org, p.reportId]));
    expect(rows).toEqual([{ outcome: "refused", size: null }]);
  });

  it("sees only its own company's orders", async () => {
    const pages = await readAll(await run(other), 1000);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.lines).toEqual([]);
  });
});

describe("compute totals", () => {
  it("matches the totals Postgres works out, month by month and overall", async () => {
    const pages = await readAll(await run(alice), small);
    const totals = computeTotals(year, pages);
    const expected = await sqlTotals(orgId, year);
    expect(totals.overall).toEqual({ orders: expected.orders, units: expected.units, revenue: Number(expected.cents) / 100 });
    expect(totals.by_month.map((m) => m.month)).toEqual(Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`));
    expect(totals.by_month.reduce((n, m) => n + m.units, 0)).toBe(expected.units);
    const productUnits = totals.by_product.reduce((n, p) => n + p.units, 0) + totals.other_products.units;
    expect(productUnits).toBe(expected.units);
  });

  it("gives the same totals however the lines were paged, and every time it runs", async () => {
    const paged = computeTotals(year, await readAll(await run(alice), small));
    const large = computeTotals(year, await readAll(await run(alice), 1000));
    expect(paged).toEqual(large);
    expect(computeTotals(year, await readAll(await run(alice), 1000))).toEqual(large);
  });

  it("lists the top 50 products by revenue and adds up the rest", () => {
    const lines = Array.from({ length: 52 }, (_, i) => ({ o: i + 1, m: 1, p: i + 1, c: 1, q: 1, r: (i + 1) * 100 }));
    const totals = computeTotals(2026, [{ lines, products: {}, customers: { 1: "Only customer" }, next: null }]);
    expect(totals.by_product).toHaveLength(50);
    expect(totals.by_product[0]).toMatchObject({ product_id: 52, revenue: 52 });
    expect(totals.other_products).toEqual({ products: 2, units: 2, revenue: 3 }); // products 1 and 2
    expect(totals.by_customer).toEqual([{ customer_id: 1, name: "Only customer", orders: 52, revenue: 1378 }]);
  });
});

describe("save report", () => {
  type Row = { requested_by: string; year: number; totals: { overall: { orders: number } }; lines_read: number };
  const rowsFor = (org: string, reportId: string) =>
    owner(org, async (db) =>
      (
        await db.query<Row>("SELECT requested_by, year, totals, lines_read FROM sales_reports WHERE org_id = $1 AND report_id = $2", [org, reportId])
      ).rows,
    );

  it("writes one row owned by the user, and the same row again when it is retried", async () => {
    const p = await run(alice);
    const pages = await readAll(p, 1000);
    const totals = computeTotals(year, pages);
    const read = { lines: pages.reduce((n, pg) => n + pg.lines.length, 0), pages: pages.length };
    await saveReport(p, totals, read);
    await saveReport(p, totals, read); // a retry, or a replay whose result was lost
    const rows = await rowsFor(orgId, p.reportId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ requested_by: p.tenant.userId, year, lines_read: read.lines });
    expect(rows[0]!.totals.overall.orders).toBe(totals.overall.orders);
  });

  it("saves nothing for someone who has left the company", async () => {
    const p = await run(alice);
    const gone = { ...defaultReportDeps(), lookupRole: async () => null };
    await expect(saveReport(p, computeTotals(year, []), { lines: 0, pages: 1 }, gone)).rejects.toBeInstanceOf(ReportRefused);
    expect(await rowsFor(orgId, p.reportId)).toEqual([]);
  });

  it("never saves over another person's report with the same ID", async () => {
    const mine = await run(alice);
    const reportId = mine.reportId;
    await saveReport(mine, computeTotals(year, []), { lines: 0, pages: 1 });
    const someoneElse = { ...mine, tenant: { ...mine.tenant, userId: "someone-else" } };
    const stillMember = { ...defaultReportDeps(), lookupRole: async () => "member" as const };
    await expect(saveReport(someoneElse, computeTotals(year, []), { lines: 0, pages: 1 }, stillMember)).rejects.toBeInstanceOf(ReportRefused);
    expect((await rowsFor(orgId, reportId))[0]!.requested_by).toBe(mine.tenant.userId);
  });

  it("puts a report in the asking company only", async () => {
    const p = await run(other);
    await saveReport(p, computeTotals(year, []), { lines: 0, pages: 1 });
    expect(await rowsFor(orgId, p.reportId)).toEqual([]);
    expect(await rowsFor(p.tenant.orgId, p.reportId)).toHaveLength(1);
  });
});

describe("publish report", () => {
  type State = { outcome: string | null; outcome_reason: string | null; approved_by: string | null; published_at: string | null };
  const stateOf = (org: string, reportId: string) =>
    owner(org, async (db) =>
      (
        await db.query<State>(
          `SELECT r.outcome, r.outcome_reason, s.approved_by, s.published_at::text
           FROM report_runs r LEFT JOIN sales_reports s ON s.org_id = r.org_id AND s.report_id = r.report_id
           WHERE r.org_id = $1 AND r.report_id = $2`,
          [org, reportId],
        )
      ).rows[0]!,
    );
  const roles = (approver: "admin" | "member" | null, starter: "admin" | "member" | null, p: ReportParams) => ({
    ...defaultReportDeps(),
    lookupRole: async (userId: string) => (userId === p.tenant.userId ? starter : approver),
  });
  const saved = async () => {
    const p = await run(alice);
    await saveReport(p, computeTotals(year, []), { lines: 0, pages: 1 });
    return p;
  };
  const approval = { approverId: "an-admin", requestId: "test" };

  it("publishes once, and a retry keeps the first approval and time", async () => {
    const p = await saved();
    const first = await publishReport(p, approval, roles("admin", "member", p));
    const again = await publishReport(p, { approverId: "another-admin", requestId: "retry" }, roles("admin", "member", p));
    expect(again).toEqual(first);
    expect(await stateOf(orgId, p.reportId)).toMatchObject({ outcome: "published", approved_by: "an-admin" });
  });

  it.each([
    ["the approver is no longer an admin", "member" as const, "member" as const, "no longer a company admin"],
    ["the approver has left the company", null, "member" as const, "approved this report is no longer a member"],
    ["the starter has left the company", "admin" as const, null, "asked for this report is no longer a member"],
  ])("refuses, and publishes nothing, when %s", async (_what, approver, starter, words) => {
    const p = await saved();
    const err = await publishReport(p, approval, roles(approver, starter, p)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ReportRefused);
    expect((err as Error).message).toContain(words);
    expect((err as Error).message).toMatch(/^Refused:/);
    expect(await stateOf(orgId, p.reportId)).toMatchObject({ approved_by: null, published_at: null });
  });

  it("records only the first way a run ended", async () => {
    const p = await saved();
    await endRun(p, "refused", "Refused: first reason");
    await endRun(p, "expired", "Expired: later");
    expect(await stateOf(orgId, p.reportId)).toMatchObject({ outcome: "refused", outcome_reason: "Refused: first reason" });
  });
});
