import type { McpServer } from "@modelcontextprotocol/server";
import { waitUntil } from "cloudflare:workers";
import { dataResult, noted, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import { canShowForm, confirmAction } from "../confirm/confirm";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { requestPublish } from "../events/messages";
import { recordOrderEvents } from "../events/outbox";
import { type CreatedOrder, createOrder, OrderInputError } from "../sales/create-order";
import { CreateOrderInput, CreateOrderOutput, todayUtc } from "../sales/shapes";
import { type Currency, currencyFor } from "../settings/settings";
import { tenantEnvelope } from "../tenant/names";
import { databaseError, toolError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsWrite } from "./scopes";

/** The order in words, for the person confirming it. submit_draft uses it too. */
export function orderSummary(o: CreatedOrder, currency: Currency): string {
  const lines = o.lines.map((l) => `- ${l.quantity} x ${plain(l.product)} at ${currency} ${l.unit_price} = ${currency} ${l.line_total}`).join("\n");
  return `Save an order for ${plain(o.customer)} on ${o.order_date}, total ${currency} ${o.total}:\n${lines}\nAn order can't be changed or cancelled here once it is saved.`;
}

export function createdText(o: CreatedOrder, currency: Currency): string {
  const lines = o.lines.map((l) => `- ${l.quantity} x ${plain(l.product)} at ${currency} ${l.unit_price} = ${currency} ${l.line_total}`).join("\n");
  return `Created order #${o.order_id} for ${plain(o.customer)} on ${o.order_date}, total ${currency} ${o.total}:\n${lines}`;
}

export const PRICE_CHANGED = "A price or a name changed at this very moment, so nothing was saved. Call the tool again to see the order as it is now.";

export function registerCreateOrder(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "create_order",
    {
      title: "Create an order",
      description:
        "Record a new order for an existing customer of the user's company, from the chat, with no form: the customer, " +
        "and the products and quantities. Prefer start_order, which opens an order form, when the user wants to place " +
        "an order; use create_order when the client can't show the form or the user asks you to record it for them. " +
        "Each line is charged at the product's current catalog price, which is saved on the order. The user must confirm " +
        "before anything is saved. In most apps they do that in a form this tool opens. If it answers with a " +
        "confirmation_token instead, show the user the priced order, and only when they say yes, in a later message, call " +
        "it again with the same input and that token. Each confirmed call records a new order, with all its lines " +
        "together. If it reports a problem, nothing was saved: fix what it names and try again.",
      inputSchema: CreateOrderInput,
      outputSchema: withNotice(CreateOrderOutput),
      scopeChallenge: needsWrite,
      // Not read-only: it writes (when confirmed). Not destructive: it only
      // adds an order and never changes or removes one. Not idempotent: the
      // same confirmed call twice makes two orders. Closed world: it only
      // touches this company's database.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ preview_only, confirmation_token, ...args }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "create_order");
      if (limited) return limited;
      try {
        // A preview runs the very same code (every check, today's prices, the
        // same transaction) and then rolls the transaction back, so what the
        // user confirms is exactly what would be saved. The order number is
        // only known once saved, so a preview leaves it out.
        const currency = await currencyFor(tenant);
        const run = (outcome: "commit" | "rollback", expected?: string) =>
          forTenant(
            tenant,
            async (db) => {
              const created = await createOrder(db, tenant.orgId, { customer: args.customer, lines: args.lines, orderDate: args.order_date ?? todayUtc() });
              // Never save anything but what was confirmed.
              if (expected !== undefined && orderSummary(created, currency) !== expected) throw new OrderInputError(PRICE_CHANGED);
              // Its events are saved in this same transaction (step 15), so a
              // preview, or a save that fails, leaves none behind.
              await recordOrderEvents(db, tenantEnvelope(tenant), created, { announceOrder: true });
              return created;
            },
            outcome,
          );
        const draft = await run("rollback");
        const summary = orderSummary(draft, currency);
        const asPreview = { status: "preview" as const, currency, ...draft, order_id: null };

        // The order form asks for prices first, in an app that will open its own form later.
        if (preview_only && canShowForm(ctx)) {
          return dataResult(`PREVIEW, NOT SAVED. ${summary}`, asPreview);
        }
        const decision = await confirmAction(ctx, tenant, { tool: "create_order", args, summary, word: "SAVE" }, preview_only ? undefined : confirmation_token);
        if (decision.state === "stop") return decision.result;
        if (decision.state === "preview") {
          return { content: [{ type: "text", text: decision.text }], structuredContent: noted({ ...asPreview, confirmation: decision.confirmation }) };
        }

        const order = await run("commit", summary);
        // After the save, and after the reply is on its way: the queue tells
        // subscribers. A slow or missing one never holds up this call.
        waitUntil(requestPublish(tenantEnvelope(tenant)));
        return dataResult(createdText(order, currency), { status: "created" as const, currency, ...order });
      } catch (err) {
        if (err instanceof OrderInputError) return toolError(err.message);
        return databaseError("create_order", err);
      }
    },
  );
}
