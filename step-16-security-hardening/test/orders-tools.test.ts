import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { DATA_NOTICE } from "../src/text";
import { callTool, rpc } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Sana's company gets the sample data (124 orders, all in 2026); Omar's has none.
let sana: SignedIn;
let omar: SignedIn;
beforeAll(async () => {
  sana = await signUpAndConnect("Sana");
  omar = await signUpAndConnect("Omar");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sana.claims.org_id as string));
});

type Order = { order_id: number; order_date: string; customer: string; total: number };
type Page = { orders: Order[]; matching_orders: number; next_cursor: string | null };
type Summary = {
  rows: { group: string; orders: number; units: number; revenue: number }[];
  everything_else: { groups: number; units: number; revenue: number } | null;
  totals: { groups: number; orders: number; units: number; revenue: number };
};

async function page(args: Record<string, unknown>, who = sana, id = 1): Promise<Page> {
  const reply = await callTool("list_orders", args, id, who.accessToken);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent as Page;
}

async function summary(args: Record<string, unknown>, who = sana, id = 1): Promise<Summary> {
  const reply = await callTool("get_sales_summary", args, id, who.accessToken);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent as Summary;
}

// Every order the filters match, following next_cursor to the end.
async function allPages(args: Record<string, unknown>): Promise<Order[]> {
  const seen: Order[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 20; i++) {
    const p = await page({ ...args, ...(cursor ? { cursor } : {}) }, sana, i + 1);
    seen.push(...p.orders);
    if (!p.next_cursor) return seen;
    cursor = p.next_cursor;
  }
  throw new Error("list_orders never reached a last page");
}

describe("the new tools", () => {
  it("are listed as read-only", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>("tools/list", {}, 1, sana.accessToken);
    for (const name of ["list_orders", "get_sales_summary"]) {
      expect(reply.result!.tools.find((t) => t.name === name)?.annotations?.readOnlyHint, name).toBe(true);
    }
  });
});

describe("list_orders", () => {
  it("pages through every order exactly once, newest first", async () => {
    const first = await page({ limit: 50 });
    expect(first.orders).toHaveLength(50);
    expect(first.matching_orders).toBe(124);
    expect(first.next_cursor).toEqual(expect.any(String));

    const orders = await allPages({ limit: 50 });
    expect(orders).toHaveLength(124);
    expect(new Set(orders.map((o) => o.order_id)).size).toBe(124);
    const keys = orders.map((o) => `${o.order_date}#${String(o.order_id).padStart(6, "0")}`);
    expect(keys).toEqual([...keys].sort().reverse());
  });

  it("defaults to a small page", async () => {
    const p = await page({});
    expect(p.orders).toHaveLength(20);
  });

  it("filters by date range, inclusive at both ends", async () => {
    const march = await allPages({ from: "2026-03-01", to: "2026-03-31", limit: 50 });
    expect(march.length).toBeGreaterThan(0);
    expect(march.every((o) => o.order_date >= "2026-03-01" && o.order_date <= "2026-03-31")).toBe(true);
    const months = await summary({ group_by: "month", top: 36 });
    expect(march).toHaveLength(months.rows.find((r) => r.group === "2026-03")!.orders);
  });

  it("filters by customer name (any case) and by email", async () => {
    const byName = await page({ customer: "data darbar", limit: 50 });
    expect(byName.matching_orders).toBeGreaterThan(0);
    expect(byName.orders.every((o) => o.customer === "Data Darbar Stores")).toBe(true);
    const byEmail = await page({ customer: "INFO@datadarbar.example", limit: 50 });
    expect(byEmail.matching_orders).toBe(byName.matching_orders);
  });

  it("filters by product, and agrees with the product summary", async () => {
    const desk = await page({ product: "oak office desk", limit: 50 });
    const products = await summary({ group_by: "product", top: 36 });
    expect(desk.matching_orders).toBe(products.rows.find((r) => r.group === "Oak Office Desk")!.orders);
  });

  it("treats % and _ in a search as plain text", async () => {
    const p = await page({ customer: "%%" });
    expect(p.matching_orders).toBe(0);
  });

  it("refuses a made-up cursor, or one from a search with other filters", async () => {
    const bad = await callTool("list_orders", { cursor: "not-a-cursor" }, 1, sana.accessToken);
    expect(bad.result.isError).toBe(true);
    expect(bad.result.content[0]!.text).toMatch(/cursor/);

    const first = await page({ from: "2026-01-01", limit: 5 });
    const other = await callTool("list_orders", { from: "2026-02-01", limit: 5, cursor: first.next_cursor }, 2, sana.accessToken);
    expect(other.result.isError).toBe(true);
    expect(other.result.content[0]!.text).toMatch(/different filters/);
  });

  it("refuses a range that ends before it starts, and a page that is too big", async () => {
    for (const args of [{ from: "2026-05-01", to: "2026-04-01" }, { limit: 500 }, { from: "May 1st" }]) {
      const reply = await callTool("list_orders", args, 1, sana.accessToken);
      expect(reply.result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("shows only the caller's company, even with another company's cursor", async () => {
    const theirs = await page({}, omar);
    expect(theirs).toEqual({ data_notice: DATA_NOTICE, currency: "PKR", orders: [], matching_orders: 0, next_cursor: null });
    const sanas = await page({ limit: 5 });
    const replayed = await page({ limit: 5, cursor: sanas.next_cursor }, omar);
    expect(replayed.orders).toEqual([]);
  });
});

describe("get_sales_summary", () => {
  it("totals by month, oldest first, matching answer_business_question", async () => {
    const s = await summary({ group_by: "month", top: 36 });
    expect(s.rows.map((r) => r.group)).toEqual(s.rows.map((r) => r.group).sort());
    expect(s.everything_else).toBeNull();
    expect(s.totals.orders).toBe(124);

    const aov = await callTool("answer_business_question", { question: "average_order_value" }, 2, sana.accessToken);
    const [answer] = aov.result.structuredContent?.rows as { revenue: number }[];
    expect(s.totals.revenue).toBeCloseTo(answer!.revenue, 2);
    expect(s.rows.reduce((sum, r) => sum + r.revenue, 0)).toBeCloseTo(s.totals.revenue, 2);
  });

  it("shows the top groups and adds up the rest, so the parts make the total", async () => {
    for (const group_by of ["product", "customer"] as const) {
      const s = await summary({ group_by, top: 3 });
      expect(s.rows, group_by).toHaveLength(3);
      expect(s.rows[0]!.revenue).toBeGreaterThanOrEqual(s.rows[2]!.revenue);
      expect(s.everything_else?.groups).toBe(s.totals.groups - 3);
      const shown = s.rows.reduce((sum, r) => sum + r.revenue, 0);
      expect(shown + s.everything_else!.revenue, group_by).toBeCloseTo(s.totals.revenue, 2);
      expect(s.rows.reduce((sum, r) => sum + r.units, 0) + s.everything_else!.units).toBe(s.totals.units);
    }
  });

  it("matches top_products for the same products", async () => {
    const s = await summary({ group_by: "product", top: 5 });
    const top = await callTool("answer_business_question", { question: "top_products", limit: 5 }, 2, sana.accessToken);
    const rows = top.result.structuredContent?.rows as { product: string; revenue: number }[];
    expect(s.rows.map((r) => [r.group, r.revenue])).toEqual(rows.map((r) => [r.product, r.revenue]));
  });

  it("keeps the most recent months when asked for fewer", async () => {
    const all = await summary({ group_by: "month", top: 36 });
    const last3 = await summary({ group_by: "month", top: 3 });
    expect(last3.rows.map((r) => r.group)).toEqual(all.rows.slice(-3).map((r) => r.group));
  });

  it("respects the date range", async () => {
    const s = await summary({ group_by: "month", from: "2026-03-01", to: "2026-04-30" });
    expect(s.rows.map((r) => r.group)).toEqual(["2026-03", "2026-04"]);
  });

  it("shows nothing of another company", async () => {
    const s = await summary({ group_by: "customer" }, omar);
    expect(s).toEqual({ data_notice: DATA_NOTICE, currency: "PKR", group_by: "customer", rows: [], everything_else: null, totals: { groups: 0, orders: 0, units: 0, revenue: 0 } });
  });
});
