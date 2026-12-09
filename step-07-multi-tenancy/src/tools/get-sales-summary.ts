import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { GROUP_BY, type Summary, salesSummary } from "../sales/orders";
import { databaseError } from "./errors";

const day = (what: string) => z.iso.date().optional().describe(`${what}, as YYYY-MM-DD. Leave out for no limit.`);

const Input = z
  .object({
    group_by: z
      .enum(GROUP_BY)
      .describe("month: revenue for each month. product: products ranked by revenue. customer: customers ranked by revenue."),
    from: day("Only count orders on or after this day"),
    to: day("Only count orders on or before this day"),
    top: z
      .number()
      .int()
      .min(1)
      .max(36)
      .default(12)
      .describe("How many groups to show: the biggest products or customers, or the most recent months. 1 to 36, default 12. The rest are added up in everything_else."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

const Output = z.object({
  group_by: z.enum(GROUP_BY),
  rows: z
    .array(
      z.object({
        group: z.string().describe("The month (YYYY-MM), product or customer."),
        detail: z.string().nullable().describe("The product's category or the customer's city. null for months."),
        orders: z.number().int(),
        units: z.number().int(),
        revenue: z.number().describe("PKR actually paid."),
        share_pct: z.number().describe("This group's share of total revenue, in percent."),
      }),
    )
    .describe("Months oldest first; products and customers biggest first."),
  everything_else: z
    .object({ groups: z.number().int(), units: z.number().int(), revenue: z.number() })
    .nullable()
    .describe("All the groups not shown, added up. null when every group is shown."),
  totals: z.object({ groups: z.number().int(), orders: z.number().int(), units: z.number().int(), revenue: z.number() }),
});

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
  server.registerTool(
    "get_sales_summary",
    {
      title: "Summarize sales",
      description:
        "Total the user's company's sales by month, product or customer, over an optional date range: revenue in " +
        "PKR (the price actually paid), orders, units and each group's share. Returns the top groups plus the rest " +
        "added up and the grand totals, so the answer stays short. Use it for \"how did sales go this quarter?\", " +
        "\"best products since June\" or \"who are our biggest customers?\". Use list_orders to see individual orders.",
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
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
