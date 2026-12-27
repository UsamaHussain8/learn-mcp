import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { withNotice } from "../answers/untrusted";
import { describeRun, loadReport, reportResult, ReportStatusOutput } from "../reports/status";
import type { Tenant } from "../tenant/tenant";
import { databaseError, toolError } from "../answers/errors";
import { needsRead } from "./scopes";

// get_report_status (step 13): how far one of the user's sales report runs
// has got. Read-only. The work is in src/reports/status.ts, shared with the
// run's MCP task (step 14). This tool is how a client WITHOUT the Tasks
// extension follows a report, and how anyone follows a report's approval.

export const GetReportStatusInput = z
  .object({
    report_id: z
      .uuid()
      .optional()
      .describe("The report_id start_sales_report or generate_sales_report returned. Leave it out for the user's most recent report."),
  })
  // Unknown keys (a company, a user) are refused: whose runs these are
  // always comes from the verified token.
  .strict();

export function registerGetReportStatus(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Check one of the user's own sales reports (from start_sales_report or generate_sales_report): whether it is still running and on which " +
        "step, whether it is waiting for a company admin's approval, how it ended (published, refused or expired) and " +
        "why, and once saved, its headline numbers (orders, units, revenue, best month, top product and top customer). " +
        "Give the report_id start_sales_report returned, or leave it out for the user's most recent report. It shows " +
        "only reports the signed-in user started. If it isn't finished, tell the user it is still running; don't call " +
        "start_sales_report again for the same year.",
      inputSchema: GetReportStatusInput,
      outputSchema: withNotice(ReportStatusOutput),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      try {
        const loaded = await loadReport(tenant, report_id ?? null);
        if (loaded) return reportResult(describeRun(loaded.run, loaded.saved, loaded.engine));
      } catch (err) {
        return databaseError("get_report_status", err);
      }
      return toolError(
        report_id
          ? `No report ${report_id} was found among the reports you started. Check the report_id that start_sales_report or generate_sales_report returned.`
          : "You haven't started any sales reports in this company yet.",
      );
    },
  );
}
