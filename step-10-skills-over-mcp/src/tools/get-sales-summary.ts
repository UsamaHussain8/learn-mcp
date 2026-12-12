import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { type Summary, salesSummary } from "../sales/orders";
import { SalesSummaryInput, SalesSummaryOutput } from "../sales/shapes";
import { WIDGET_URIS } from "../widgets/resources";
import { databaseError } from "./errors";

function asText(s: Summary): string {
  if (s.totals.orders === 0) return "No sales in that period.";
  const lines = s.rows.map(
    (r) => `- ${r.group}${r.detail ? ` (${r.detail})` : ""}: PKR ${r.revenue} (${r.share_pct}%), ${r.orders} order(s), ${r.units} unit(s)`,
  );
  if (s.everything_else) {
    lines.push(`- ${s.everything_else.groups} other ${s.group_by}(s): PKR ${s.everything_else.revenue}, ${s.everything_else.units} unit(s)`);
  }
  return `Sales by ${s.group_by}. Total PKR ${s.totals.revenue} from ${s.totals.orders} order(s), ${s.totals.units} unit(s):\n${lines.join("\n")}`;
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
        "one get the same numbers as text. Amounts are in the company's reporting currency: quote the code get_company_settings gives, even where this result's text says PKR.",
      inputSchema: SalesSummaryInput,
      outputSchema: SalesSummaryOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.salesChart } },
    },
    async ({ group_by, from, to, top }) => {
      try {
        const summary = await forTenant(tenant, (db) => salesSummary(db, tenant.orgId, group_by, { from, to }, top));
        return { content: [{ type: "text", text: asText(summary) }], structuredContent: summary };
      } catch (err) {
        return databaseError("get_sales_summary", err);
      }
    },
  );
}
