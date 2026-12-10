import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { type CreatedOrder, createOrder, OrderInputError } from "../sales/create-order";
import { databaseError, toolError } from "./errors";

// Today in UTC, as YYYY-MM-DD: the default order date, and the latest one allowed.
function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

// strictObject: an unknown field (say, unit_price) is an error, not silently
// dropped, so the model learns at once that it can't set it.
const Line = z.strictObject({
  product: z.string().trim().min(1).max(100).describe("The product's exact name, any case, e.g. \"Oak Office Desk\"."),
  quantity: z.number().int().min(1).max(10_000).describe("Whole units, 1 to 10,000."),
});

const Input = z
  .strictObject({
    customer: z
      .string()
      .trim()
      .min(1)
      .max(254)
      .describe("Who the order is for: the customer's email (best), or their exact name, any case. The customer must already exist."),
    lines: z
      .array(Line)
      .min(1)
      .max(50)
      .describe("What they ordered, 1 to 50 lines, each product once. Prices come from the catalog; they can't be set here."),
    order_date: z
      .iso.date()
      .optional()
      .describe("The order's date, YYYY-MM-DD, from 2000-01-01 up to today. Leave out for today."),
    confirmed: z
      .boolean()
      .default(false)
      .describe(
        "Leave out (or false) first: you get a preview with prices and total, and nothing is saved. Set true only " +
          "after showing the user that preview and getting their yes in a later message, with the same customer, lines and date.",
      ),
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.lines.forEach((line, i) => {
      const key = line.product.trim().toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "product"],
          message: `"${line.product}" appears more than once. Put each product on one line and add up the quantities.`,
        });
      }
      seen.add(key);
    });
    if (v.order_date && (v.order_date < "2000-01-01" || v.order_date > todayUtc())) {
      ctx.addIssue({ code: "custom", path: ["order_date"], message: "order_date must be between 2000-01-01 and today." });
    }
  });

const Output = z.object({
  status: z
    .enum(["preview", "created"])
    .describe("preview: checked and priced, NOT saved; ask the user to confirm. created: saved."),
  order_id: z.number().int().nullable().describe("The new order's number in the company. null in a preview."),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number().describe("Today's list price, in PKR. Once created, fixed on this order."),
      line_total: z.number(),
    }),
  ),
  units: z.number().int(),
  total: z.number().describe("The order's total in PKR."),
});

function asText(o: CreatedOrder, confirmed: boolean): string {
  const lines = o.lines.map((l) => `- ${l.quantity} x ${l.product} at PKR ${l.unit_price} = PKR ${l.line_total}`).join("\n");
  if (!confirmed) {
    return (
      `PREVIEW, NOT SAVED. Order for ${o.customer} on ${o.order_date}, total PKR ${o.total}:\n${lines}\n` +
      "Show this to the user and ask them to confirm. Only after they say yes, call create_order again with the " +
      "same customer, lines and order_date and confirmed: true."
    );
  }
  return `Created order #${o.order_id} for ${o.customer} on ${o.order_date}, total PKR ${o.total}:\n${lines}`;
}

export function registerCreateOrder(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the user's company: the customer, and the products and " +
        "quantities. Each line is charged at the product's current catalog price, which is saved on the order. " +
        "Always two steps: first call it WITHOUT confirmed, which checks everything and returns a priced preview " +
        "while saving nothing. Show the preview to the user and ask them to confirm, even if their request was " +
        "complete. Only when they say yes, in a later message, call it again with the same input and " +
        "confirmed: true to save the order and all its lines together. Each confirmed call records a new order. " +
        "If it reports a problem, nothing was saved: fix what it names and try again.",
      inputSchema: Input,
      outputSchema: Output,
      // Not read-only: it writes (when confirmed). Not destructive: it only
      // adds an order and never changes or removes one. Not idempotent: the
      // same confirmed call twice makes two orders. Closed world: it only
      // touches this company's database.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, lines, order_date, confirmed }) => {
      try {
        // A preview runs the very same code (every check, today's prices, the
        // same transaction) and then rolls the transaction back, so what the
        // user confirms is exactly what would be saved. The order number is
        // only known once saved, so a preview leaves it out.
        const order = await forTenant(
          tenant,
          (db) => createOrder(db, tenant.orgId, { customer, lines, orderDate: order_date ?? todayUtc() }),
          confirmed ? "commit" : "rollback",
        );
        const structured = { status: confirmed ? ("created" as const) : ("preview" as const), ...order, order_id: confirmed ? order.order_id : null };
        return { content: [{ type: "text", text: asText(order, confirmed) }], structuredContent: structured };
      } catch (err) {
        if (err instanceof OrderInputError) return toolError(err.message);
        return databaseError("create_order", err);
      }
    },
  );
}
