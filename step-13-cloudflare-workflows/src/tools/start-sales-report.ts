import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/for-tenant";
import { ReportParamsSchema } from "../reports/params";
import { recordRun } from "../reports/store";
import { checkWriteLimit } from "../state/rate-limit";
import { tenantEnvelope } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { databaseError, safeLogFields, toolError } from "./errors";

// start_sales_report (step 13): starts a run of the generate_sales_report
// Workflow (src/reports/workflow.ts) for the signed-in user and answers
// straight away with its run ID. The Workflow reads the year's orders, totals
// them and saves the report in the background; get_report_status follows it.
// Long work never runs inside one tool call.

const thisYear = () => new Date().getUTCFullYear();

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
        "instead. Each call starts a new report, so don't call it again for the same year unless the user asks: check " +
        "get_report_status instead.",
      inputSchema: StartSalesReportInput,
      outputSchema: StartSalesReportOutput,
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

      const year = asked ?? thisYear();
      if (year > thisYear()) return toolError(`${year} hasn't started yet, so there are no sales to report. Choose ${thisYear()} or earlier.`);

      const reportId = crypto.randomUUID();
      // The step 7 tenant envelope, built from the verified token, through the
      // same schema the Workflow checks its params with.
      const params = ReportParamsSchema.parse({ tenant: tenantEnvelope(tenant), reportId, year });

      // Record the run BEFORE starting it, so its owner is known before
      // anything can ask about it, and its first step can check it.
      try {
        await forTenant(tenant, (db) => recordRun(db, tenant.orgId, { reportId, requestedBy: tenant.userId, year }));
      } catch (err) {
        return databaseError("start_sales_report", err);
      }

      try {
        // The instance ID is the report ID, which the Workflow checks.
        await env.SALES_REPORTS.create({ id: reportId, params });
      } catch (err) {
        // The run is recorded but didn't start: get_report_status will say so.
        console.error(JSON.stringify({ event: "report_start_failed", reportId, orgId: tenant.orgId, ...safeLogFields(err) }));
        return toolError("The report couldn't be started just now. Try the same call again in a moment.");
      }

      console.log(JSON.stringify({ event: "report_started", reportId, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, year }));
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
