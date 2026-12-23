import { env } from "cloudflare:workers";
import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { forTenant } from "../db/for-tenant";
import type { ReportTotals } from "../reports/params";
import { readReport, readRun, type RunRecord, type SavedReportRecord } from "../reports/store";
import type { Tenant } from "../tenant/tenant";
import { databaseError, safeLogFields, toolError } from "./errors";

// get_report_status (step 13): how far one of the user's sales report runs
// has got. Read-only.
//
// Whose run it is comes from Neon, not from the Workflow engine: the engine
// would give any run's status to anyone holding its ID, so the tool first
// finds the run in report_runs, for the caller's company (row-level security)
// and the caller themselves (requested_by), and only then asks the engine
// about it. A run ID of a colleague's or another company's gets the same
// answer as a made-up one.
//
// The run's own records in Neon (its outcome, its saved report) are the
// truth about how it ended. The engine adds what only it knows: whether a
// run still in progress is running, waiting or has crashed.

const STATUSES = ["queued", "running", "waiting", "paused", "complete", "errored", "terminated", "unknown"] as const;
type Status = (typeof STATUSES)[number];
const ENDED = new Set<Status>(["complete", "errored", "terminated"]);

export const GetReportStatusInput = z
  .object({
    report_id: z
      .uuid()
      .optional()
      .describe("The report_id start_sales_report returned. Leave it out for the user's most recent report."),
  })
  // Unknown keys (a company, a user) are refused: whose runs these are
  // always comes from the verified token.
  .strict();

const Summary = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
  best_month: z.string().nullable().describe("The month with the most revenue, as YYYY-MM, or null if nothing sold."),
  top_product: z.string().nullable(),
  top_customer: z.string().nullable(),
  saved_at: z.string(),
  published_at: z.string().nullable().describe("When an admin's approval published it; null if not published."),
});

export const GetReportStatusOutput = z.object({
  report_id: z.uuid(),
  year: z.number().int(),
  status: z
    .enum(STATUSES)
    .describe("queued or running: in progress. waiting: waiting for approval or between retries. complete: ended (see outcome). errored: a step failed every retry."),
  finished: z.boolean().describe("True when nothing more will happen to this run."),
  outcome: z
    .enum(["published", "refused", "expired"])
    .nullable()
    .describe("How it ended: published (approved), refused (someone lost the right; see error) or expired (not approved in time). Null while it runs."),
  awaiting_approval: z.boolean().describe("True when the report is saved and waiting for a company admin to call approve_report."),
  current_step: z.string().nullable().describe("The step the run last started, such as 'read orders page 3' or 'wait for approval'."),
  error: z.string().nullable().describe("Why the run was refused, expired or failed, if it was."),
  created_at: z.string(),
  summary: Summary.nullable().describe("Once the report is saved: its headline numbers."),
});

type Output = z.infer<typeof GetReportStatusOutput>;

// Only the Workflow's own messages are worded for users. Any other error (a
// database message, a stack) stays in the logs.
function safeError(message: string | undefined): string | null {
  if (!message) return null;
  // The engine's copy of an error may carry a prefix ("Error: NonRetryableError: ...").
  const ours = /(?:^|: )((?:Stopped|Refused|Expired): .*|This year has more than .*)$/s.exec(message);
  if (ours?.[1]) return ours[1].slice(0, 300);
  return "A step of the report failed after all its retries. Start the report again; if it keeps failing, the logs have the details.";
}

function summarize(saved: SavedReportRecord): z.infer<typeof Summary> {
  const t: ReportTotals = saved.totals;
  const best = [...t.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  return {
    orders: t.overall.orders,
    units: t.overall.units,
    revenue: t.overall.revenue,
    best_month: best && best.revenue > 0 ? best.month : null,
    top_product: t.by_product[0]?.name ?? null,
    top_customer: t.by_customer[0]?.name ?? null,
    saved_at: saved.saved_at,
    published_at: saved.published_at,
  };
}

function asText(o: Output): string {
  const name = `The ${o.year} sales report (${o.report_id})`;
  const numbers = o.summary
    ? ` ${o.summary.orders} orders, ${o.summary.units} units, revenue ${o.summary.revenue.toFixed(2)}.` +
      (o.summary.best_month ? ` Best month ${o.summary.best_month}.` : "") +
      (o.summary.top_product ? ` Top product: ${o.summary.top_product}.` : "") +
      (o.summary.top_customer ? ` Top customer: ${o.summary.top_customer}.` : "")
    : "";
  if (o.outcome === "published") return `${name} is published.${numbers}`;
  if (o.outcome) return `${name} was ${o.outcome}. ${o.error ?? ""}${numbers ? `\nSaved totals:${numbers}` : ""}`.trim();
  if (o.awaiting_approval) return `${name} is saved and waiting for a company admin to approve it with approve_report.${numbers}`;
  if (o.finished) return `${name} has ${o.status}. ${o.error ?? ""}`.trim();
  return `${name} is ${o.status}${o.current_step ? `, on step "${o.current_step}".` : "."} It is still running in the background; check again in a little while.`;
}

/** Puts the run's records and the engine's status together into one answer. */
export function describeRun(run: RunRecord, saved: SavedReportRecord | null, engine: { status: Status; error: string | null }): Output {
  let status = engine.status;
  let error = engine.error;
  if (run.outcome) {
    // Recorded by the run's own last step: it has ended, whatever the engine still says.
    status = "complete";
    error = run.outcome === "published" ? null : safeError(run.outcome_reason ?? undefined);
  } else if (status === "unknown") {
    // The engine has no such run: it never started, or it ended long enough
    // ago that the engine has forgotten it (retention is 3 days).
    error = "This report run can't be found any more and didn't finish. Start the report again.";
  }
  const finished = ENDED.has(status) || status === "unknown";
  const awaiting = !finished && saved !== null && run.current_step === "wait for approval";
  return {
    report_id: run.report_id,
    year: run.year,
    status,
    finished,
    outcome: run.outcome,
    awaiting_approval: awaiting,
    current_step: run.current_step,
    error,
    created_at: run.created_at,
    summary: saved ? summarize(saved) : null,
  };
}

export function registerGetReportStatus(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "get_report_status",
    {
      title: "Check a sales report",
      description:
        "Check one of the user's own sales reports (from start_sales_report): whether it is still running and on which " +
        "step, whether it is waiting for a company admin's approval, how it ended (published, refused or expired) and " +
        "why, and once saved, its headline numbers (orders, units, revenue, best month, top product and top customer). " +
        "Give the report_id start_sales_report returned, or leave it out for the user's most recent report. It shows " +
        "only reports the signed-in user started. If it isn't finished, tell the user it is still running; don't call " +
        "start_sales_report again for the same year.",
      inputSchema: GetReportStatusInput,
      outputSchema: GetReportStatusOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ report_id }) => {
      // First, which run, from Neon: only a run that is the caller's goes on.
      let run: RunRecord | null;
      try {
        run = await forTenant(tenant, (db) => readRun(db, tenant.orgId, tenant.userId, report_id ?? null));
      } catch (err) {
        return databaseError("get_report_status", err);
      }
      if (!run) {
        return toolError(
          report_id
            ? `No report ${report_id} was found among the reports you started. Check the report_id that start_sales_report returned.`
            : "You haven't started any sales reports in this company yet.",
        );
      }

      // Then the engine, for this run we know is the caller's.
      const engine: { status: Status; error: string | null } = { status: "unknown", error: null };
      try {
        const s = await (await env.SALES_REPORTS.get(run.report_id)).status();
        engine.status = s.status === "waitingForPause" ? "paused" : (STATUSES as readonly string[]).includes(s.status) ? (s.status as Status) : "unknown";
        engine.error = safeError(s.error?.message);
      } catch (err) {
        console.error(JSON.stringify({ event: "report_status_unavailable", reportId: run.report_id, orgId: tenant.orgId, ...safeLogFields(err) }));
      }

      // Last, the run's records again, read AFTER the engine's status. A step
      // commits its writes before the engine marks it done, so if the engine
      // says the run has ended, these reads see everything it wrote. Read
      // before, they could miss the last step's writes (a run that is
      // "complete" with no outcome yet).
      let saved: SavedReportRecord | null;
      try {
        const id = run.report_id;
        const fresh = await forTenant(tenant, async (db) => ({
          run: await readRun(db, tenant.orgId, tenant.userId, id),
          saved: await readReport(db, tenant.orgId, tenant.userId, id),
        }));
        run = fresh.run ?? run;
        saved = fresh.saved;
      } catch (err) {
        return databaseError("get_report_status", err);
      }

      const output = describeRun(run, saved, engine);
      return { content: [{ type: "text" as const, text: asText(output) }], structuredContent: output };
    },
  );
}
