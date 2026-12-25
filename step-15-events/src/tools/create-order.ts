import type { McpServer } from "@modelcontextprotocol/server";
import { waitUntil } from "cloudflare:workers";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { requestPublish } from "../events/messages";
import { recordOrderEvents } from "../events/outbox";
import { type CreatedOrder, createOrder, OrderInputError } from "../sales/create-order";
import { CreateOrderInput, CreateOrderOutput, todayUtc } from "../sales/shapes";
import { type Currency, currencyFor } from "../settings/settings";
import { tenantEnvelope } from "../tenant/names";
import { databaseError, toolError } from "./errors";
import { checkWriteLimit } from "../state/rate-limit";

function asText(o: CreatedOrder, confirmed: boolean, currency: Currency): string {
  const lines = o.lines.map((l) => `- ${l.quantity} x ${l.product} at ${currency} ${l.unit_price} = ${currency} ${l.line_total}`).join("\n");
  if (!confirmed) {
    return (
      `PREVIEW, NOT SAVED. Order for ${o.customer} on ${o.order_date}, total ${currency} ${o.total}:\n${lines}\n` +
      "Show this to the user and ask them to confirm. Only after they say yes, call create_order again with the " +
      "same customer, lines and order_date and confirmed: true."
    );
  }
  return `Created order #${o.order_id} for ${o.customer} on ${o.order_date}, total ${currency} ${o.total}:\n${lines}`;
}

export function registerCreateOrder(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the user's company, from the chat, with no form: the customer, " +
        "and the products and quantities. Prefer start_order, which opens an order form, when the user wants to place " +
        "an order; use create_order when the client can't show the form or the user asks you to record it for them. " +
        "Each line is charged at the product's current catalog price, which is saved on the order. Always two steps: " +
        "first call it WITHOUT confirmed, which checks everything and returns a priced preview while saving nothing. " +
        "Show the preview to the user and ask them to confirm, even if their request was complete. Only when they say " +
        "yes, in a later message, call it again with the same input and confirmed: true to save the order and all its " +
        "lines together. Each confirmed call records a new order. If it reports a problem, nothing was saved: fix what " +
        "it names and try again.",
      inputSchema: CreateOrderInput,
      outputSchema: CreateOrderOutput,
      // Not read-only: it writes (when confirmed). Not destructive: it only
      // adds an order and never changes or removes one. Not idempotent: the
      // same confirmed call twice makes two orders. Closed world: it only
      // touches this company's database.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ customer, lines, order_date, confirmed }) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "create_order");
      if (limited) return limited;
      try {
        // A preview runs the very same code (every check, today's prices, the
        // same transaction) and then rolls the transaction back, so what the
        // user confirms is exactly what would be saved. The order number is
        // only known once saved, so a preview leaves it out.
        const [order, currency] = await Promise.all([
          forTenant(
            tenant,
            async (db) => {
              const created = await createOrder(db, tenant.orgId, { customer, lines, orderDate: order_date ?? todayUtc() });
              // Its events are saved in this same transaction (step 15), so a
              // preview, or a save that fails, leaves none behind.
              await recordOrderEvents(db, tenantEnvelope(tenant), created, { announceOrder: true });
              return created;
            },
            confirmed ? "commit" : "rollback",
          ),
          currencyFor(tenant),
        ]);
        // After the save, and after the reply is on its way: the queue tells
        // subscribers. A slow or missing one never holds up this call.
        if (confirmed) waitUntil(requestPublish(tenantEnvelope(tenant)));
        const structured = { status: confirmed ? ("created" as const) : ("preview" as const), currency, ...order, order_id: confirmed ? order.order_id : null };
        return { content: [{ type: "text", text: asText(order, confirmed, currency) }], structuredContent: structured };
      } catch (err) {
        if (err instanceof OrderInputError) return toolError(err.message);
        return databaseError("create_order", err);
      }
    },
  );
}
