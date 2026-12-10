import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { CursorError, listOrders, type OrderRow } from "../sales/orders";
import { databaseError, toolError } from "./errors";

const day = (what: string) => z.iso.date().optional().describe(`${what}, as YYYY-MM-DD. Leave out for no limit.`);

const Input = z
  .object({
    from: day("Only orders on or after this day"),
    to: day("Only orders on or before this day"),
    customer: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .optional()
      .describe("Only this customer's orders: part of the customer's name (any case), or their full email."),
    product: z
      .string()
      .trim()
      .min(2)
      .max(100)
      .optional()
      .describe("Only orders with at least one line for this product: part of the product name (any case)."),
    limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Default 20."),
    cursor: z
      .string()
      .max(200)
      .optional()
      .describe("next_cursor from the previous page, to get the next one. Send the same filters with it. Leave out for the first page."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

const Order = z.object({
  order_id: z.number().int().describe("The company's own order number."),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string(),
  city: z.string().describe("The customer's city now."),
  lines: z.number().int().describe("How many different products the order has."),
  units: z.number().int(),
  total: z.number().describe("What the customer paid for the whole order, in PKR."),
});

const Output = z.object({
  orders: z.array(Order).describe("One page, newest first."),
  matching_orders: z.number().int().describe("How many orders match the filters in total, across all pages."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. null on the last page."),
});

function asText(orders: OrderRow[], matching: number, next: string | null): string {
  if (matching === 0) return "No orders match those filters.";
  const lines = orders.map((o) => `- #${o.order_id} ${o.order_date} ${o.customer} (${o.city}): ${o.lines} line(s), ${o.units} unit(s), PKR ${o.total}`);
  const more = next ? `More orders: call list_orders again with the same filters and cursor "${next}".` : "That's the last page.";
  return `${orders.length} of ${matching} matching order(s), newest first:\n${lines.join("\n")}\n${more}`;
}

export function registerListOrders(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "list_orders",
    {
      title: "List orders",
      description:
        "List the user's company's orders, newest first, one page at a time, with each order's date, customer, " +
        "number of lines, units and total in PKR. Filter by a date range, a customer and a product. Use it to find " +
        "or show specific orders (\"Data Darbar's orders in March\", \"who bought the Oak Office Desk?\"). For " +
        "totals and rankings use get_sales_summary instead of paging through every order. If next_cursor is set, " +
        "there are more orders: ask for the next page only if the user needs it.",
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      try {
        const page = await forTenant(tenant, (db) =>
          listOrders(db, tenant.orgId, { from, to, customer, product }, limit, cursor),
        );
        return {
          content: [{ type: "text", text: asText(page.orders, page.matching_orders, page.next_cursor) }],
          structuredContent: page,
        };
      } catch (err) {
        if (err instanceof CursorError) return toolError(err.message);
        return databaseError("list_orders", err);
      }
    },
  );
}
