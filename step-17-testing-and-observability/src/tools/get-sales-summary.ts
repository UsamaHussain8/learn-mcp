import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { type Summary, salesSummary } from "../sales/orders";
import { SalesSummaryInput, SalesSummaryOutput } from "../sales/shapes";
import { type Currency, currencyFor } from "../settings/settings";
import { WIDGET_URIS } from "../widgets/resources";
import { databaseError } from "../answers/errors";
import { needsRead } from "./scopes";

function asText(s: Summary, currency: Currency): string {
  if (s.totals.orders === 0) return "No sales in that period.";
  const lines = s.rows.map(
    (r) => `- ${plain(r.group)}${r.detail ? ` (${plain(r.detail)})` : ""}: ${currency} ${r.revenue} (${r.share_pct}%), ${r.orders} order(s), ${r.units} unit(s)`,
  );
  if (s.everything_else) {
    lines.push(`- ${s.everything_else.groups} other ${s.group_by}(s): ${currency} ${s.everything_else.revenue}, ${s.everything_else.units} unit(s)`);
  }
  return `Sales by ${s.group_by}. Total ${currency} ${s.totals.revenue} from ${s.totals.orders} order(s), ${s.totals.units} unit(s):\n${lines.join("\n")}`;
}

export function registerGetSalesSummary(server: McpServer, tenant: Tenant): void {
  // Linked to the SalesChart widget (_meta.ui.resourceUri). Hosts without MCP
  // Apps ignore the link and get the same text and structuredContent.
  registerAppTool(
    server,
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total the user's company's sales by month, product or customer, over an optional date range: revenue (the price " +
        "actually paid), orders, units and each group's share, plus the rest added up and the grand totals. " +
        "Use it for totals, trends and rankings: \"how are sales this year?\", \"revenue by month\", \"best products since " +
        "June\", \"who are our biggest customers?\". Pick group_by from the question: a trend over time is month, \"best " +
        "products\" is product, \"biggest customers\" is customer. Don't use it to see individual orders: use list_orders. " +
        "The user sees a chart (columns over time for months, ranked bars for products and customers); clients without " +
        "one get the same numbers as text. Amounts are in the company's reporting currency, named in the result's currency field; nothing is converted.",
      inputSchema: SalesSummaryInput,
      outputSchema: withNotice(SalesSummaryOutput),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ group_by, from, to, top }) => {
      try {
        // The label and the numbers are independent reads, so they run side by side.
        const [summary, currency] = await Promise.all([
          forTenant(tenant, (db) => salesSummary(db, tenant.orgId, group_by, { from, to }, top)),
          currencyFor(tenant),
        ]);
        return dataResult(asText(summary, currency), { currency, ...summary });
      } catch (err) {
        return databaseError("get_sales_summary", err);
      }
    },
  );
}
