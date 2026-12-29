import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { fitOrdersPage, MAX_FIELD_CHARS, MAX_RESULT_CHARS } from "../src/sales/payload";
import { ListOrdersOutput } from "../src/sales/shapes";
import { WIDGET_URIS } from "../src/widgets/resources";
import { callTool, rpc } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Step 9 links list_orders to the OrdersTable widget. These tests check the
// link, that the tool still answers hosts without MCP Apps the same way, and
// that a page always fits in a host's tool-result budget.

let sana: SignedIn;
beforeAll(async () => {
  sana = await signUpAndConnect("Sana");
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sana.claims.org_id as string));
});

type ListedTool = { name: string; _meta?: { ui?: { resourceUri?: string } } };

describe("list_orders and the OrdersTable widget", () => {
  it("points list_orders at the orders table, at an address with its version", async () => {
    const reply = await rpc<{ tools: ListedTool[] }>("tools/list", {}, 1, sana.accessToken);
    const tool = reply.result!.tools.find((t) => t.name === "list_orders");
    expect(tool?._meta?.ui?.resourceUri).toBe(WIDGET_URIS.ordersTable);
    expect(WIDGET_URIS.ordersTable).toMatch(/^ui:\/\/stockroom\/[0-9a-f]{12}\/orders-table\.html$/);
  });

  it("links exactly the four widget tools, each to its own widget", async () => {
    const reply = await rpc<{ tools: ListedTool[] }>("tools/list", {}, 1, sana.accessToken);
    const linked = Object.fromEntries(
      reply.result!.tools.filter((t) => t._meta?.ui?.resourceUri).map((t) => [t.name, t._meta!.ui!.resourceUri]),
    );
    expect(linked).toEqual({
      generate_sales_report: WIDGET_URIS.taskStatus,
      list_orders: WIDGET_URIS.ordersTable,
      get_sales_summary: WIDGET_URIS.salesChart,
      start_order: WIDGET_URIS.orderForm,
    });
  });

  it("still returns text and structuredContent, for hosts without MCP Apps", async () => {
    const reply = await callTool("list_orders", { limit: 5 }, 2, sana.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const text = reply.result.content.find((c) => c.type === "text")?.text ?? "";
    expect(text).toMatch(/^5 of \d+ matching order\(s\), newest first:/m);
    const page = ListOrdersOutput.parse(reply.result.structuredContent);
    expect(page.orders).toHaveLength(5);
    expect(page.next_cursor).not.toBeNull();
  });

  it("serves a full page of 50 well inside the budget", async () => {
    const reply = await callTool("list_orders", { limit: 50 }, 3, sana.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(JSON.stringify(reply.result.structuredContent).length).toBeLessThan(MAX_RESULT_CHARS);
  });
});

describe("the payload guard", () => {
  // 50 orders (list_orders' largest page) with absurdly long names.
  const longPage = {
    currency: "PKR" as const,
    orders: Array.from({ length: 50 }, (_, i) => ({
      order_id: i + 1,
      order_date: "2026-12-10",
      customer: "C".repeat(5_000),
      city: "K".repeat(5_000),
      lines: 3,
      units: 12,
      total: 123_456.78,
    })),
    matching_orders: 500,
    next_cursor: "abc",
  };

  it("keeps 50 long rows under 130 KB by clipping names, never dropping rows", () => {
    expect(JSON.stringify(longPage).length).toBeGreaterThan(MAX_RESULT_CHARS);
    const fitted = fitOrdersPage(longPage);
    expect(JSON.stringify(fitted).length).toBeLessThan(MAX_RESULT_CHARS);
    expect(fitted.orders).toHaveLength(50);
    expect(fitted.next_cursor).toBe("abc");
    expect(fitted.orders[0]!.customer).toHaveLength(MAX_FIELD_CHARS);
    expect(fitted.orders[0]!.customer.endsWith("…")).toBe(true);
    expect(fitted.orders[0]!.total).toBe(123_456.78);
  });

  it("leaves ordinary names alone", () => {
    const page = { currency: "PKR" as const, orders: [{ ...longPage.orders[0]!, customer: "Data Darbar", city: "Lahore" }], matching_orders: 1, next_cursor: null };
    expect(fitOrdersPage(page)).toEqual(page);
  });
});
