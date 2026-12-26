import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { startReport } from "../reports/start";
import { checkWriteLimit } from "../state/rate-limit";
import type { Tenant } from "../tenant/tenant";
import { needsWrite } from "./scopes";

// start_sales_report (step 13): starts a run of the generate_sales_report
// Workflow (src/reports/workflow.ts) for the signed-in user and answers
// straight away with its run ID. The Workflow reads the year's orders, totals
// them and saves the report in the background; get_report_status follows it.
// Long work never runs inside one tool call.
//
// From step 14, generate_sales_report starts the same run as an MCP task. This
// tool stays for clients without the Tasks extension.

export const StartSalesReportInput = z
  .object({
    year: z
      .number()
      .int()
      .min(2000)
      .max(2100)
      .optional()
      .describe("The calendar year to report on, for example 2026. Leave it out for the current year."),
  })
  // Unknown keys (a company, a user) are refused, never ignored: the company
  // and the person always come from the verified token.
  .strict();

export const StartSalesReportOutput = z.object({
  report_id: z.uuid().describe("The run's ID. Pass it to get_report_status to follow the report."),
  year: z.number().int(),
  status: z.literal("started"),
});

export function registerStartSalesReport(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "start_sales_report",
    {
      title: "Start a yearly sales report",
      description:
        "Start building the company's sales report for one calendar year: revenue, orders and units by month, the top " +
        "products and the top customers. It runs in the background and returns a report_id right away; the report is " +
        "NOT ready when this returns. Then call get_report_status with that report_id to see which step it is on and, " +
        "when it has finished, a summary of the report. For a quick total over a date range, use get_sales_summary " +
        "instead. Prefer generate_sales_report, which starts the same report; use this one if that doesn't work in your " +
        "client. Each call starts a new report, so don't call it again for the same year unless the user asks: check " +
        "get_report_status instead.",
      inputSchema: StartSalesReportInput,
      outputSchema: StartSalesReportOutput,
      scopeChallenge: needsWrite,
      // Not read-only: it records a run and leads to a saved report. Not
      // destructive: it only adds a report, never changes or removes data.
      // Not idempotent: two calls start two runs. Closed world: it only
      // touches this company's own data.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ year: asked }) => {
      // The write rate limit first (step 11), so a refused call starts nothing.
      const limited = await checkWriteLimit(tenant, "start_sales_report");
      if (limited) return limited;

      const started = await startReport(tenant, "start_sales_report", asked);
      if (started.error) return started.error;
      const { reportId, year } = started;

      const result = { report_id: reportId, year, status: "started" as const };
      return {
        content: [
          {
            type: "text" as const,
            text:
              `The ${year} sales report has started (report_id ${reportId}). It runs in the background and isn't ready yet. ` +
              "Call get_report_status with this report_id to follow it.",
          },
        ],
        structuredContent: result,
      };
    },
  );
}
