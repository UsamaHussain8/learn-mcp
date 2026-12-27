import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { withTenant } from "../src/db/tenant";
import { MAX_RESULT_CHARS } from "../src/sales/payload";
import { CreateOrderOutput, SalesSummaryOutput, StartOrderOutput } from "../src/sales/shapes";
import { callTool, rpc } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Step 9's SalesChart and OrderForm: get_sales_summary still answers hosts
// without MCP Apps the same way, start_order lists only the caller's own
// company's customers and products, and the form's two calls to create_order
// (a preview, then the same arguments with its confirmation_token) save one order.

// Zara's company gets the sample data; Bilal's company is empty.
let zara: SignedIn;
let bilal: SignedIn;
beforeAll(async () => {
  zara = await signUpAndConnect("Zara");
  bilal = await signUpAndConnect("Bilal");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, zara.claims.org_id as string));
});

// What's really in a company's database, read as the owner.
async function catalog(orgId: string): Promise<{ customers: number; products: number; orders: number }> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) => {
    const { rows } = await db.query<{ customers: number; products: number; orders: number }>(
      `SELECT (SELECT count(*)::int FROM customers WHERE org_id = $1) AS customers,
              (SELECT count(*)::int FROM products WHERE org_id = $1) AS products,
              (SELECT count(*)::int FROM orders WHERE org_id = $1) AS orders`,
      [orgId],
    );
    return rows[0]!;
  });
}

describe("get_sales_summary and the SalesChart widget", () => {
  it("still returns text and structuredContent, for hosts without MCP Apps", async () => {
    const reply = await callTool("get_sales_summary", { group_by: "month" }, 1, zara.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.content.find((c) => c.type === "text")?.text).toMatch(/^Sales by month\. Total PKR /m);
    const summary = SalesSummaryOutput.parse(reply.result.structuredContent);
    expect(summary.rows.length).toBeGreaterThan(0);
  });

  it("keeps its largest answer far inside the budget", async () => {
    const reply = await callTool("get_sales_summary", { group_by: "customer", top: 36 }, 2, zara.accessToken);
    expect(JSON.stringify(reply.result).length).toBeLessThan(MAX_RESULT_CHARS);
  });
});

describe("start_order", () => {
  it("is read-only and takes no unknown arguments", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, zara.accessToken);
    expect(reply.result!.tools.find((t) => t.name === "start_order")?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const smuggled = await callTool("start_order", { org_id: bilal.claims.org_id }, 2, zara.accessToken);
    expect(smuggled.result.isError).toBe(true);
  });

  it("lists exactly the caller's own customers and products, and echoes the hints", async () => {
    const own = await catalog(zara.claims.org_id as string);
    const reply = await callTool(
      "start_order",
      { customer: "Data Darbar", lines: [{ product: "desk", quantity: 2 }] },
      3,
      zara.accessToken,
    );
    expect(reply.result.isError).toBeFalsy();
    const form = StartOrderOutput.parse(reply.result.structuredContent);
    expect(form.customers).toHaveLength(Math.min(own.customers, 200));
    expect(form.products).toHaveLength(Math.min(own.products, 200));
    expect(form.products.every((p) => p.unit_price >= 0)).toBe(true);
    expect(form.suggested).toEqual({ customer: "Data Darbar", lines: [{ product: "desk", quantity: 2 }] });
    expect(JSON.stringify(reply.result).length).toBeLessThan(MAX_RESULT_CHARS);
    // The text tells a host without the form to take the order in the chat.
    expect(reply.result.content.find((c) => c.type === "text")?.text).toContain("create_order");
  });

  it("gives an empty company an empty form, not someone else's", async () => {
    const reply = await callTool("start_order", {}, 4, bilal.accessToken);
    const form = StartOrderOutput.parse(reply.result.structuredContent);
    expect(form.customers).toEqual([]);
    expect(form.products).toEqual([]);
  });
});

describe("the OrderForm's calls to create_order", () => {
  it("previews, then saves exactly one order when the same arguments come back with the preview's token", async () => {
    const orgId = zara.claims.org_id as string;
    const form = StartOrderOutput.parse((await callTool("start_order", {}, 1, zara.accessToken)).result.structuredContent);
    // What the form sends: the customer's email and two products from the lists.
    const args = {
      customer: form.customers[0]!.email,
      lines: [
        { product: form.products[0]!.name, quantity: 2 },
        { product: form.products[1]!.name, quantity: 1 },
      ],
    };
    const before = await catalog(orgId);

    const preview = await callTool("create_order", { ...args, preview_only: true }, 2, zara.accessToken);
    expect(preview.result.isError).toBeFalsy();
    const priced = CreateOrderOutput.parse(preview.result.structuredContent);
    expect(priced.status).toBe("preview");
    expect(priced.order_id).toBeNull();
    expect((await catalog(orgId)).orders).toBe(before.orders);

    const placed = await callTool("create_order", { ...args, confirmation_token: priced.confirmation!.confirmation_token }, 3, zara.accessToken);
    expect(placed.result.isError).toBeFalsy();
    const saved = CreateOrderOutput.parse(placed.result.structuredContent);
    expect(saved.status).toBe("created");
    expect(saved.order_id).toBeGreaterThan(0);
    // The confirmed order is the previewed one.
    expect(saved.total).toBe(priced.total);
    expect(saved.lines).toEqual(priced.lines);
    expect((await catalog(orgId)).orders).toBe(before.orders + 1);
  });
});
