import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { CursorError, listOrders, type OrderRow } from "../sales/orders";
import { fitOrdersPage } from "../sales/payload";
import { ListOrdersInput, ListOrdersOutput } from "../sales/shapes";
import { type Currency, currencyFor } from "../settings/settings";
import { WIDGET_URIS } from "../widgets/resources";
import { databaseError, toolError } from "../answers/errors";
import { needsRead } from "./scopes";

function asText(orders: OrderRow[], matching: number, next: string | null, currency: Currency): string {
  if (matching === 0) return "No orders match those filters.";
  const lines = orders.map((o) => `- #${o.order_id} ${o.order_date} ${plain(o.customer)} (${plain(o.city)}): ${o.lines} line(s), ${o.units} unit(s), ${currency} ${o.total}`);
  const more = next ? `More orders: call list_orders again with the same filters and cursor "${next}".` : "That's the last page.";
  return `${orders.length} of ${matching} matching order(s), newest first:\n${lines.join("\n")}\n${more}`;
}

export function registerListOrders(server: McpServer, tenant: Tenant): void {
  // registerAppTool is registerTool plus the MCP Apps link: _meta.ui.resourceUri
  // tells a host that supports MCP Apps to render the OrdersTable widget with
  // this tool's result. Hosts without MCP Apps ignore it and still get the
  // same text and structuredContent as before.
  registerAppTool(
    server,
    "list_orders",
    {
      title: "List orders",
      description:
        "Show individual orders of the user's company, newest first, one page at a time: each order's number, date, " +
        "customer, city, lines, units and total. Filter by date range, customer and product. Use it when the " +
        "user wants to see, browse or find SPECIFIC orders: \"show my orders from March\", \"Data Darbar's orders\", " +
        "\"who bought the Oak Office Desk?\", \"list the latest orders\". Don't use it for totals, trends or rankings " +
        "(\"how are sales\", \"best products\"): use get_sales_summary. Don't use it to place an order: use start_order. " +
        "The user sees an interactive orders table they can sort and page through; clients without one get the same " +
        "orders as text. If next_cursor is set there are more orders: ask for the next page only if the user needs it. " +
        "Amounts are in the company's reporting currency, named in the result's currency field; nothing is converted.",
      inputSchema: ListOrdersInput,
      outputSchema: withNotice(ListOrdersOutput),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.ordersTable } },
    },
    async ({ from, to, customer, product, limit, cursor }) => {
      try {
        const [orders, currency] = await Promise.all([
          forTenant(tenant, (db) => listOrders(db, tenant.orgId, { from, to, customer, product }, limit, cursor)),
          currencyFor(tenant),
        ]);
        const page = fitOrdersPage({ currency, ...orders });
        return dataResult(asText(page.orders, page.matching_orders, page.next_cursor, page.currency), page);
      } catch (err) {
        if (err instanceof CursorError) return toolError(err.message);
        return databaseError("list_orders", err);
      }
    },
  );
}
