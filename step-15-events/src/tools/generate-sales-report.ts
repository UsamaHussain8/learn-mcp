import { registerAppTool } from "@modelcontextprotocol/ext-apps/server";
import { CLIENT_CAPABILITIES_META_KEY, type McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { declaresTasksExtension, type TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { startReport } from "../reports/start";
import { describeRun, loadReport, reportResult, ReportStatusOutput } from "../reports/status";
import { checkWriteLimit } from "../state/rate-limit";
import type { Tenant } from "../tenant/tenant";
import { WIDGET_URIS } from "../widgets/resources";
import { databaseError, toolError } from "./errors";
import { StartSalesReportInput } from "./start-sales-report";

// generate_sales_report (step 14): the yearly sales report as an MCP task.
// It starts the step 13 Workflow and answers straight away:
// - to a client that declared the Tasks extension on this request, with a
//   task handle. The client then calls tasks/get until the report is there
//   (src/reports/task-store.ts). The model needs no status tool.
// - to any other client, with the run's current status and its report_id, to
//   follow with get_report_status. MCP Tasks forbids sending a handle to a
//   client that didn't declare support, and this way the tool still works.

//
// A report over more than a year waits for the user to confirm its size, in a
// form that only a client with tasks AND form elicitation can show. Any other
// client is asked to do one year at a time, before anything starts.

export const GenerateSalesReportInput = StartSalesReportInput.extend({
  to_year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Only for one report over several years: the last year, with year as the first. Leave it out for a single year."),
});

// The part of a request's declared client capabilities that matters here.
const Capabilities = z.object({ elicitation: z.object({ form: z.unknown(), url: z.unknown() }).partial() });

/** Whether this request's client can show a form while the task waits. "elicitation: {}" means form mode. */
function canConfirm(ctx: ServerContext): boolean {
  if (!declaresTasksExtension(ctx)) return false;
  const envelope = ctx.mcpReq.envelope as Record<string, unknown> | undefined;
  const declared = Capabilities.safeParse(envelope?.[CLIENT_CAPABILITIES_META_KEY]);
  if (!declared.success) return false;
  const { form, url } = declared.data.elicitation;
  return form !== undefined || url === undefined;
}

export function registerGenerateSalesReport(server: McpServer, tenant: Tenant, tasks: TasksExtension): void {
  // Linked to the TaskStatus widget, which shows the run's progress and then the
  // report. Hosts without MCP Apps ignore the link.
  registerAppTool(
    server,
    "generate_sales_report",
    {
      title: "Generate a yearly sales report",
      description:
        "Build the company's sales report for one calendar year, or for several with to_year: orders, units and revenue, with the best month, top " +
        "product and top customer. It takes from a few seconds to a few minutes. In a client that supports MCP tasks, " +
        "it runs as a task and the finished report arrives as the result. In any other client it returns a report_id " +
        "while the report is still running: call get_report_status with it to get the report. For a quick total over a " +
        "date range, use get_sales_summary instead. Each call starts a new report, so don't call it again for the same " +
        "year unless the user asks. A report over more than one year first asks the user to confirm its size. The user sees " +
        "a live progress card that turns into the report, so don't repeat every number.",
      inputSchema: GenerateSalesReportInput,
      // The same shape as get_report_status: the finished report, or for a
      // client without tasks, how far it has got.
      outputSchema: ReportStatusOutput,
      // As start_sales_report: it records a run and leads to a saved report,
      // only ever adds one, and two calls start two runs.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      _meta: { ui: { resourceUri: WIDGET_URIS.taskStatus } },
    },
    async ({ year, to_year }, ctx) => {
      if (to_year !== undefined && to_year !== (year ?? new Date().getUTCFullYear()) && !canConfirm(ctx)) {
        return toolError("A report over more than one year needs the user to confirm its size in a form, which this client can't show for a task. Make one report per year instead: call this tool once for each year, without to_year.");
      }
      const limited = await checkWriteLimit(tenant, "generate_sales_report");
      if (limited) return limited;

      const started = await startReport(tenant, "generate_sales_report", year, to_year);
      if (started.error) return started.error;

      if (declaresTasksExtension(ctx)) return tasks.create(ctx, { context: { reportId: started.reportId } });

      try {
        const loaded = await loadReport(tenant, started.reportId);
        if (!loaded) return toolError(`Report ${started.reportId} was started but can't be read yet. Call get_report_status with this report_id in a moment.`);
        const result = reportResult(describeRun(loaded.run, loaded.saved, loaded.engine));
        result.content[0]!.text += " Call get_report_status with this report_id to follow it.";
        return result;
      } catch (err) {
        return databaseError("generate_sales_report", err);
      }
    },
  );
}
