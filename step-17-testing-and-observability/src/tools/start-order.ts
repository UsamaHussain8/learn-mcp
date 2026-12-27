import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { orderFormChoices } from "../sales/order-form";
import { MAX_RESULT_CHARS } from "../sales/payload";
import { StartOrderInput, StartOrderOutput, type StartOrderResult } from "../sales/shapes";
import { WIDGET_URIS } from "../widgets/resources";
import { currencyFor } from "../settings/settings";
import { databaseError } from "../answers/errors";
import { truncateText } from "./truncate";
import { needsWrite } from "./scopes";

// Opens the OrderForm widget. It only READS: the company's customers and
// products, so the user can pick from them in the form. The form then calls
// create_order itself, through the host, first for a priced preview and then,
// when the user clicks "Place order", to save it. start_order never
// writes anything, and it takes no company or user: those come from the token.

function asText(r: StartOrderResult): string {
  return truncateText(
    `Opened an order form with ${r.customers.length} customer(s) and ${r.products.length} product(s) to choose from` +
      `${r.suggested.customer ? `, for "${plain(r.suggested.customer)}"` : ""}. The user fills it in and places the order ` +
      "there. If the client can't show the form, don't wait for it: take the order in the chat with create_order " +
      "(it asks the user to confirm before it saves). Customers: " +
      `${r.customers.map((c) => plain(c.name)).join(", ")}. Products: ${r.products.map((p) => `${plain(p.name)} (${r.currency} ${p.unit_price})`).join(", ")}.`,
  );
}

export function registerStartOrder(server: McpServer, tenant: Tenant): void {
  registerAppTool(
    server,
    "start_order",
    {
      title: "Open an order form",
      description:
        "Open an order form for the user's company, where the user picks a customer and products, sees a priced preview " +
        "and places the order themselves. Use it whenever the user wants to place, record, enter or start a new order: " +
        "\"I want to place an order\", \"new order for Data Darbar\", \"open an order form\". Pass any customer and " +
        "products they already mentioned so the form starts filled in. It saves nothing itself, and it doesn't show past " +
        "orders: use list_orders for those. The user sees an interactive order form. If the client can't show it, or the " +
        "user wants you to record the order for them in the chat, use create_order instead.",
      inputSchema: StartOrderInput,
      outputSchema: withNotice(StartOrderOutput),
      scopeChallenge: needsWrite,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.orderForm } },
    },
    async ({ customer, lines }) => {
      try {
        const [choices, currency] = await Promise.all([forTenant(tenant, (db) => orderFormChoices(db, tenant.orgId)), currencyFor(tenant)]);
        const result: StartOrderResult = { currency, ...choices, suggested: { customer: customer ?? null, lines: lines ?? [] } };
        const size = JSON.stringify(result).length;
        if (size > MAX_RESULT_CHARS) throw new Error(`start_order result is ${size} characters, over the ${MAX_RESULT_CHARS} budget.`);
        return dataResult(asText(result), result);
      } catch (err) {
        return databaseError("start_order", err);
      }
    },
  );
}
