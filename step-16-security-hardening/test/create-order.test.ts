import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { withTenant } from "../src/db/tenant";
import { callConfirmed, callTool, rpc } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Hina's company gets the sample data (124 orders); Kamran's has none.
let hina: SignedIn;
let kamran: SignedIn;
beforeAll(async () => {
  hina = await signUpAndConnect("Hina");
  kamran = await signUpAndConnect("Kamran");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, hina.claims.org_id as string));
});

type Created = {
  order_id: number;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  units: number;
  total: number;
};

const DARBAR = "info@datadarbar.example";

// Reads straight from the database as the owner, acting for that company, to
// check what really got saved.
async function counts(orgId: string): Promise<{ orders: number; lines: number; last: number }> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) => {
    const { rows } = await db.query<{ orders: number; lines: number; last: number }>(
      `SELECT (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders,
              (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS lines,
              (SELECT coalesce(max(order_id), 0)::int FROM orders WHERE org_id = $1) AS last`,
      [orgId],
    );
    return rows[0]!;
  });
}

// The whole way: the preview, then the yes, which saves.
async function create(args: Record<string, unknown>, who = hina, id = 1) {
  return (await callConfirmed("create_order", args, id, who.accessToken)).result;
}

// The first call only: a preview.
async function preview(args: Record<string, unknown>, who = hina, id = 1) {
  return (await callTool("create_order", args, id, who.accessToken)).result;
}

describe("create_order", () => {
  it("is annotated as a write that adds, never destroys, and isn't safe to repeat", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, hina.accessToken);
    expect(reply.result!.tools.find((t) => t.name === "create_order")?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    });
  });

  it("first returns a priced preview and saves nothing", async () => {
    const before = await counts(hina.claims.org_id as string);
    const args = { customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 2 }, { product: "LED Desk Lamp", quantity: 3 }] };

    const first = await preview(args);
    expect(first.isError, JSON.stringify(first.content)).toBeFalsy();
    const shown = first.structuredContent as Created & { status: string };
    expect(shown.status).toBe("preview");
    expect(shown.order_id).toBeNull();
    expect(shown.customer).toBe("Data Darbar Stores");
    expect(shown.lines.find((l) => l.product === "Oak Office Desk")).toEqual({
      product: "Oak Office Desk",
      quantity: 2,
      unit_price: 45500,
      line_total: 91000,
    });
    expect(first.content[0]!.text).toMatch(/^NOT DONE YET\. Save an order for Data Darbar Stores/);
    expect(first.content[0]!.text).toMatch(/confirmation_token: v1\./);
    expect(await counts(hina.claims.org_id as string)).toEqual(before);

    // preview_only is a preview too.
    const again = await preview({ ...args, preview_only: true });
    expect((again.structuredContent as { status: string }).status).toBe("preview");
    expect(await counts(hina.claims.org_id as string)).toEqual(before);

    // Confirming saves exactly what the preview showed.
    const saved = await create(args);
    const order = saved.structuredContent as Created & { status: string };
    expect(order.status).toBe("created");
    expect(order.order_id).toBe(before.last + 1);
    expect({ ...order, status: "preview", order_id: null }).toEqual({ ...shown, confirmation: undefined });
    expect(saved.content[0]!.text).toMatch(/^Created order #/m);
  });

  it("checks a preview as strictly as a confirmed call", async () => {
    const before = await counts(hina.claims.org_id as string);
    const bad = await preview({ customer: DARBAR, lines: [{ product: "Gold Plated Stapler", quantity: 1 }] });
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/"Gold Plated Stapler"/);
    expect(await counts(hina.claims.org_id as string)).toEqual(before);
  });

  it("saves the order and its lines, priced from the catalog, under the next order number", async () => {
    const before = await counts(hina.claims.org_id as string);
    const result = await create({
      customer: DARBAR,
      order_date: "2026-12-01",
      lines: [
        { product: "oak office desk", quantity: 2 },
        { product: "LED DESK LAMP", quantity: 3 },
      ],
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    const order = result.structuredContent as Created;
    expect(order.order_id).toBe(before.last + 1);
    expect(await counts(hina.claims.org_id as string)).toEqual({ orders: before.orders + 1, lines: before.lines + 2, last: before.last + 1 });
    expect(order.customer).toBe("Data Darbar Stores");
    const desk = order.lines.find((l) => l.product === "Oak Office Desk")!;
    expect(desk).toEqual({ product: "Oak Office Desk", quantity: 2, unit_price: 45500, line_total: 91000 });
    expect(order.units).toBe(5);
    expect(order.total).toBeCloseTo(order.lines.reduce((s, l) => s + l.line_total, 0), 2);

    // list_orders sees it, with the same total.
    const listed = await callTool("list_orders", { from: "2026-12-01", to: "2026-12-01" }, 2, hina.accessToken);
    expect(listed.result.structuredContent?.orders).toContainEqual(expect.objectContaining({ order_id: order.order_id, total: order.total }));
  });

  it("keeps the price paid when the catalog price changes later", async () => {
    const result = await create({ customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1 }] });
    const order = result.structuredContent as Created;
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: hina.claims.org_id as string }, (db) =>
      db.query("UPDATE products SET list_price = 99999 WHERE org_id = $1 AND name = 'Oak Office Desk'", [hina.claims.org_id]),
    );
    const listed = await callTool("list_orders", { from: order.order_date, to: order.order_date, limit: 50 }, 2, hina.accessToken);
    expect(listed.result.structuredContent?.orders).toContainEqual(expect.objectContaining({ order_id: order.order_id, total: 45500 }));
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: hina.claims.org_id as string }, (db) =>
      db.query("UPDATE products SET list_price = 45500 WHERE org_id = $1 AND name = 'Oak Office Desk'", [hina.claims.org_id]),
    );
  });

  it("defaults the date to today", async () => {
    const order = (await create({ customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1 }] })).structuredContent as Created;
    expect(order.order_date).toBe(new Date().toISOString().slice(0, 10));
  });

  it("gives orders created at the same moment different, consecutive numbers", async () => {
    const before = await counts(hina.claims.org_id as string);
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((i) => create({ customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: i }] }, hina, i)),
    );
    const ids = results.map((r) => (r.structuredContent as Created).order_id).sort((a, b) => a - b);
    expect(ids).toEqual([1, 2, 3, 4, 5].map((i) => before.last + i));
  });

  it("saves nothing when a product doesn't exist, and names it", async () => {
    const before = await counts(hina.claims.org_id as string);
    const result = await create({
      customer: DARBAR,
      lines: [
        { product: "Oak Office Desk", quantity: 1 },
        { product: "Gold Plated Stapler", quantity: 1 },
      ],
    });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/"Gold Plated Stapler".*Nothing was saved/);
    expect(await counts(hina.claims.org_id as string)).toEqual(before);
  });

  it("refuses an unknown customer with a message that says what to give", async () => {
    const result = await create({ customer: "nobody@example.com", lines: [{ product: "Oak Office Desk", quantity: 1 }] });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/No customer "nobody@example.com" was found\. Give the customer's email/);
  });

  it("refuses bad input before touching the database", async () => {
    const before = await counts(hina.claims.org_id as string);
    const bad: Record<string, unknown>[] = [
      { customer: DARBAR, lines: [] },
      { customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 0 }] },
      { customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1.5 }] },
      { customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1, unit_price: 1 }] },
      { customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1 }, { product: "oak office desk", quantity: 2 }] },
      { customer: DARBAR, order_date: "2999-01-01", lines: [{ product: "Oak Office Desk", quantity: 1 }] },
      { customer: DARBAR, order_date: "yesterday", lines: [{ product: "Oak Office Desk", quantity: 1 }] },
    ];
    for (const args of bad) {
      const result = await create(args);
      expect(result.isError, JSON.stringify(args)).toBe(true);
    }
    expect(await counts(hina.claims.org_id as string)).toEqual(before);
  });

  it("says which product is repeated", async () => {
    const result = await create({
      customer: DARBAR,
      lines: [
        { product: "Oak Office Desk", quantity: 1 },
        { product: "oak office desk", quantity: 2 },
      ],
    });
    expect(result.content[0]!.text).toMatch(/appears more than once/);
  });

  it("can't reach another company's customers or products", async () => {
    // Kamran's company has no customers. Hina's customer email, from Kamran,
    // gets exactly the same answer as an email nobody has.
    const result = await create({ customer: DARBAR, lines: [{ product: "Oak Office Desk", quantity: 1 }] }, kamran);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(
      (await create({ customer: "nobody@example.com", lines: [{ product: "Oak Office Desk", quantity: 1 }] }, kamran)).content[0]!.text.replace(
        "nobody@example.com",
        DARBAR,
      ),
    );
    expect(await counts(kamran.claims.org_id as string)).toEqual({ orders: 0, lines: 0, last: 0 });
  });
});
