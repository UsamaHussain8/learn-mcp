import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inSpan, whose } from "../spans";
import { plain } from "../text";
import { findMemberName } from "../auth/companies";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { APPROVAL_EVENT, type ApprovalEvent, ApprovalEventSchema, yearsLabel } from "../reports/params";
import { type CompanyRun, readCompanyRun, readReport, type SavedReportRecord } from "../reports/store";
import { checkWriteLimit } from "../state/rate-limit";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError, safeLogFields, toolError } from "../answers/errors";
import { needsAdmin } from "./scopes";

// approve_report (step 13): a company admin approves a saved sales report,
// which sends the approval event to its waiting Workflow run. The run then
// re-checks, in the database, that this admin is still an admin and the
// report's starter is still a member, and only then publishes it. This tool
// publishes nothing itself.

export const ApproveReportInput = z
  .object({
    report_id: z.uuid().describe("The report_id of the report to approve, from start_sales_report or get_report_status."),
    confirmation_token: confirmationToken,
  })
  // Unknown keys (a company, a user) are refused: the company and the
  // approver always come from the verified token.
  .strict();

export const ApproveReportOutput = orConfirmation(
  z.object({
    report_id: z.uuid(),
    status: z.literal("approval_sent"),
  }),
);

export function registerApproveReport(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "approve_report",
    {
      title: "Approve a sales report",
      description:
        "Approve a saved sales report of this company so that it is published. Only company admins can approve. The " +
        "report must be waiting for approval (get_report_status shows awaiting_approval). Approving hands the decision " +
        "to the report's background run, which checks once more that you are still an admin and that the person who " +
        "asked for the report is still a member before publishing; call get_report_status afterwards to see that it " +
        "was published. Only approve when the user clearly asks to approve this specific report. " +
        HOW_TO_CONFIRM,
      inputSchema: ApproveReportInput,
      outputSchema: ApproveReportOutput,
      scopeChallenge: needsAdmin,
      // Not read-only: it leads to the report being published. Not
      // destructive: publishing adds a mark, it removes or overwrites nothing.
      // Idempotent: a second approval of the same run changes nothing more
      // (the run takes the first one; the report is published once).
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id, confirmation_token }, ctx) => {
      const limited = await checkWriteLimit(tenant, "approve_report");
      if (limited) return limited;
      // The role was read from the membership table on this request. The run
      // checks it again, right before it publishes.
      if (tenant.role !== "admin") return adminOnly("approve sales reports");

      let run: CompanyRun | null;
      try {
        // Any run of THIS company (row-level security and the token's
        // company): another company's run ID looks like a made-up one.
        run = await forTenant(tenant, (db) => readCompanyRun(db, tenant.orgId, report_id));
      } catch (err) {
        return databaseError("approve_report", err);
      }
      if (!run) return toolError(`No report ${report_id} was found in this company. Check the report_id.`);
      if (run.outcome) return toolError(`Report ${report_id} has already ended (${run.outcome}), so there is nothing to approve.`);
      if (run.current_step !== "wait for approval") {
        return toolError(`Report ${report_id} isn't ready for approval yet (it is on "${run.current_step ?? "starting"}"). Check get_report_status and try again when it is saved.`);
      }

      // The admin sees whose report it is and what it says before publishing it.
      let saved: SavedReportRecord | null;
      let askedBy: string;
      try {
        saved = await forTenant(tenant, (db) => readReport(db, tenant.orgId, run.requested_by, run.report_id));
        askedBy = run.requested_by === tenant.userId ? "you" : ((await findMemberName(env.DB, tenant.orgId, run.requested_by)) ?? "someone who has left the company");
      } catch (err) {
        return databaseError("approve_report", err);
      }
      if (!saved) return toolError(`Report ${report_id} has no saved numbers yet, so there is nothing to approve. Check get_report_status.`);
      const { orders, units, revenue } = saved.totals.overall;
      const summary =
        `Publish the ${yearsLabel(run.year, run.to_year)} sales report, asked for by ${plain(askedBy)}: ${orders} orders, ${units} units, ` +
        `revenue ${saved.totals.currency ?? ""} ${revenue}. A published report can't be unpublished.`;
      const decision = await confirmAction(ctx, tenant, { tool: "approve_report", args: { report_id }, summary, word: "PUBLISH" }, confirmation_token);
      if (decision.state === "stop") return decision.result;
      if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: { confirmation: decision.confirmation } };

      const payload: ApprovalEvent = ApprovalEventSchema.parse({ approverId: tenant.userId, requestId: tenant.requestId });
      try {
        await inSpan("workflow.send_event", { ...whose(tenant), "stockroom.report_id": run.report_id, "stockroom.workflow_event": APPROVAL_EVENT }, async () => {
          const instance = await env.SALES_REPORTS.get(run.report_id);
          await instance.sendEvent({ type: APPROVAL_EVENT, payload });
        });
      } catch (err) {
        console.error(JSON.stringify({ event: "report_approval_failed", reportId: run.report_id, orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
        return toolError("The approval couldn't be delivered to the report just now (it may have ended). Check get_report_status, then try again.", "failed", "workflow");
      }

      console.log(JSON.stringify({ event: "report_approval_sent", reportId: run.report_id, orgId: tenant.orgId, approverId: tenant.userId, requestId: tenant.requestId }));
      const result = { report_id: run.report_id, status: "approval_sent" as const };
      return {
        content: [
          {
            type: "text" as const,
            text: `Approval sent for the ${yearsLabel(run.year, run.to_year)} sales report ${run.report_id}. It publishes after a final check that you are still an admin; call get_report_status to confirm.`,
          },
        ],
        structuredContent: result,
      };
    },
  );
}
