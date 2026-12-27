import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalEvent,
  ApprovalEventSchema,
  CONFIRMATION_EVENT,
  CONFIRMATION_STEP,
  CONFIRMATION_TIMEOUT,
  type ConfirmationEvent,
  needsConfirmation,
  type OrdersPage,
  type PageCursor,
  REPORT_LIMITS,
  type ReportParams,
  ReportParamsSchema,
} from "./params";
import {
  checkAccess,
  checkConfirmation,
  checkNoAnswer,
  DECLINED_REASON,
  endRun,
  measureReport,
  NO_ANSWER_REASON,
  publishReport,
  readOrdersPage,
  ReportRefused,
  saveReport,
} from "./steps";
import { inSpan, whose } from "../spans";
import { computeTotals } from "./totals";

// generate_sales_report (step 13): a Cloudflare Workflow that totals a year of
// one company's sales, saves the report for the person who asked, waits for
// a company admin to approve it, then publishes it.
//
// A Workflow is durable: Cloudflare saves what each step.do returns, and if
// the Worker restarts, is redeployed or the run is retried, finished steps
// are NOT run again; their saved results are handed back instead. So:
// - Everything that touches the outside world (Neon, D1) is inside a step.
// - The code between steps only uses the params and earlier steps' results,
//   so it decides the same way every time the run is replayed.
// - Step names are fixed, or built from a page number that comes from saved
//   results, so a replay finds each saved result under the same name.
// - Every step is idempotent (src/reports/steps.ts explains why each one is),
//   because a step that fails part way, or whose result is lost, runs again.
//
// WHILE IT WAITS FOR APPROVAL
// step.waitForEvent puts the instance to sleep: its status is "waiting", it
// uses no CPU and is not billed for time, and it doesn't count against the
// account's limit on instances running at once. Cloudflare keeps its saved
// step results, so nothing is held in memory. When approve_report sends the
// event (instance.sendEvent), the engine wakes the instance, replays it from
// the saved results without re-running any finished step, and the wait
// returns the event. An event sent before the wait began is kept and handed
// over when the wait starts. If no event arrives within APPROVAL_TIMEOUT
// (7 days), the wait throws, and the run ends as expired.
//
// WHILE IT WAITS FOR A CONFIRMATION (step 14)
// A report over more than a year first waits, the same way, for the person who
// asked to confirm its size. The run's MCP task is then input_required, and
// tasks/update sends the answer as an event (src/reports/task-store.ts).
//
// HOW A RUN ENDS
// - published: an admin approved it, and both people still had the right.
// - refused: someone lost the right (the starter left the company, or the
//   approver is no longer an admin); the reason is recorded in report_runs
//   and returned. The run itself completes: refusing is a result, not a crash.
// - expired: nobody approved it in time.
// - cancelled: stopped before it saved anything. The person declined the size
//   or didn't answer in time, and the run ends itself; or they cancelled the
//   task, which records it and terminates the instance from outside, so no
//   more code here runs.
// - errored: a step failed every retry (Neon down for too long, a bug).
//
// cloudflare.config.ts declares this class under `exports` with
// exports.workflow, and binds it as SALES_REPORTS for the tools.

// For steps that talk to a database: a dropped connection, a Neon compute
// waking up or a Hyperdrive hiccup usually clears within a minute, so try 5
// more times, 10 s, 20 s, 40 s, ... apart. Each try may take 2 minutes.
const DATABASE_STEP: WorkflowStepConfig = {
  retries: { limit: 5, delay: "10 seconds", backoff: "exponential" },
  timeout: "2 minutes",
};

export const EXPIRED_REASON = `Expired: no company admin approved this report within ${APPROVAL_TIMEOUT}, so it wasn't published. The saved totals stay; start a new report to try again.`;

/** What the run returns: the instance's `output` once it is complete. */
export type ReportRunOutput = {
  report_id: string;
  year: number;
  outcome: "published" | "refused" | "expired" | "cancelled";
  /** Why it was refused, expired or cancelled; null when published. */
  reason: string | null;
  orders: number | null;
  revenue: number | null;
  approved_by: string | null;
  published_at: string | null;
};

// A refusal fails the same way on every try, so it must not be retried:
// inside a step, ReportRefused becomes NonRetryableError, which ends the
// step at once. Its message (always "Stopped: ..." or "Refused: ...") comes
// back out of step.do, where refusalReason recognises it.
async function noRetryIfRefused<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (err) {
    if (err instanceof ReportRefused) throw new NonRetryableError(err.message);
    throw err;
  }
}

// Gives a step's work a span with the report and the request that asked for it.
// Only the work: a step's saved result needs no span, and waits have none.
const traced =
  <T>(params: ReportParams, name: string, work: () => Promise<T>) =>
  () =>
    inSpan("workflow.step", { ...whose(params.tenant), "stockroom.report_id": params.reportId, "stockroom.workflow_step": name }, work);

// What comes out of step.do is the engine's copy of the error, and its
// message may carry a prefix ("Error: NonRetryableError: Refused: ..."), so
// look for the marker anywhere and keep the reason from there on.
const REFUSAL = /(?:^|: )((?:Stopped|Refused): .*)$/s;
function refusalReason(err: unknown): string | null {
  return err instanceof Error ? (REFUSAL.exec(err.message)?.[1] ?? null) : null;
}

export class SalesReportWorkflow extends WorkflowEntrypoint<Env, unknown> {
  async run(event: Readonly<WorkflowEvent<unknown>>, step: WorkflowStep): Promise<ReportRunOutput> {
    // Params are input: check them before any step. Bad params can't get
    // better on a retry, so they end the run at once.
    const parsed = ReportParamsSchema.safeParse(event.payload);
    if (!parsed.success) throw new NonRetryableError("This report run was started with params it can't use.");
    const params = parsed.data;
    // The run's ID must be the report's ID, so the report row and the run
    // can't drift apart (the status tool looks one up by the other).
    if (params.reportId !== event.instanceId) throw new NonRetryableError("This report run's ID doesn't match its report ID.");

    try {
      return await this.report(params, step);
    } catch (err) {
      const reason = refusalReason(err);
      if (!reason) throw err; // a real failure: the run ends as errored
      // Record why, then end the run as refused. Its own step, so it is saved
      // and never repeated, and safe to repeat (only the first outcome sticks).
      await step.do("record refusal", DATABASE_STEP, traced(params, "record refusal", () => endRun(params, "refused", reason)));
      return { report_id: params.reportId, year: params.year, outcome: "refused", reason, orders: null, revenue: null, approved_by: null, published_at: null };
    }
  }

  private async report(params: ReportParams, step: WorkflowStep): Promise<ReportRunOutput> {
    // 1. Is the person still a member of the company? Read-only.
    await step.do("check access", DATABASE_STEP, traced(params, "check access", () => noRetryIfRefused(() => checkAccess(params))));

    // 2. How much is there to read? For more than a year, ask first.
    await step.do("measure report", DATABASE_STEP, traced(params, "measure report", () => noRetryIfRefused(() => measureReport(params))));
    if (needsConfirmation(params)) {
      const stopped = await this.confirm(params, step);
      if (stopped) {
        await step.do("record cancellation", DATABASE_STEP, traced(params, "record cancellation", () => endRun(params, "cancelled", stopped)));
        return { report_id: params.reportId, year: params.year, outcome: "cancelled", reason: stopped, orders: null, revenue: null, approved_by: null, published_at: null };
      }
    }

    // 3. The period's order lines, one saved page at a time. Read-only.
    //    The loop is decided only by saved results (each page's `next`), so a
    //    replay walks exactly the same pages under the same names.
    const pages: OrdersPage[] = [];
    let cursor: PageCursor | null = null;
    for (let n = 1; ; n++) {
      if (n > REPORT_LIMITS.maxPages) {
        throw new NonRetryableError(
          `This report has more than ${REPORT_LIMITS.maxPages * REPORT_LIMITS.linesPerPage} order lines, more than one report can read.`,
        );
      }
      const after: PageCursor | null = cursor;
      const page: OrdersPage = await step.do(`read orders page ${n}`, DATABASE_STEP, traced(params, `read orders page ${n}`, () =>
        noRetryIfRefused(() => readOrdersPage(params, after, undefined, undefined, `read orders page ${n}`)),
      ));
      pages.push(page);
      if (!page.next) break;
      cursor = page.next;
    }
    const lines = pages.reduce((sum, p) => sum + p.lines.length, 0);

    // 4. The totals by month, product and customer. Pure arithmetic over the
    //    saved pages, so it needs no retries and gives the same answer each time.
    const totals = await step.do("compute totals", { retries: { limit: 0, delay: 0 } }, traced(params, "compute totals", async () => computeTotals(params.year, pages, params.toYear)));

    // 5. Save the report for the person who asked, after checking again that
    //    they are still a member. An upsert keyed by the run's own ID.
    await step.do("save report", DATABASE_STEP, traced(params, "save report", () => noRetryIfRefused(() => saveReport(params, totals, { lines, pages: pages.length }))));

    // 6. Wait for a company admin's approval (approve_report). See WHILE IT
    //    WAITS above. A timeout throws; it is the only error this wait raises.
    // Typed as the shape approve_report sends, but checked below all the same.
    let approval: unknown;
    try {
      const received = await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = received.payload;
    } catch {
      await step.do("record expiry", DATABASE_STEP, traced(params, "record expiry", () => endRun(params, "expired", EXPIRED_REASON)));
      return { report_id: params.reportId, year: params.year, outcome: "expired", reason: EXPIRED_REASON, orders: totals.overall.orders, revenue: totals.overall.revenue, approved_by: null, published_at: null };
    }
    // The event's payload is input: check it like any other.
    const checked = ApprovalEventSchema.safeParse(approval);
    if (!checked.success) throw new ReportRefused("Refused: the approval for this report couldn't be read, so it wasn't published.");

    // 7. Publish, after re-checking in the database that the approver is still
    //    an admin and the starter is still a member.
    const published = await step.do("publish report", DATABASE_STEP, traced(params, "publish report", () => noRetryIfRefused(() => publishReport(params, checked.data))));

    return {
      report_id: params.reportId,
      year: params.year,
      outcome: "published",
      reason: null,
      orders: totals.overall.orders,
      revenue: totals.overall.revenue,
      approved_by: published.approvedBy,
      published_at: published.publishedAt,
    };
  }

  // Waits for the person's answer to "this covers more than a year, go
  // ahead?". Returns null to go ahead, or why the run stops here. An answer
  // from someone else, or from someone who has left, throws ReportRefused.
  private async confirm(params: ReportParams, step: WorkflowStep): Promise<string | null> {
    let answer: unknown;
    try {
      const received = await step.waitForEvent<ConfirmationEvent>(CONFIRMATION_STEP, { type: CONFIRMATION_EVENT, timeout: CONFIRMATION_TIMEOUT });
      answer = received.payload;
    } catch {
      await step.do("check no answer", DATABASE_STEP, traced(params, "check no answer", () => noRetryIfRefused(() => checkNoAnswer(params))));
      return NO_ANSWER_REASON;
    }
    const { confirmed } = await step.do("check confirmation", DATABASE_STEP, traced(params, "check confirmation", () => noRetryIfRefused(() => checkConfirmation(params, answer))));
    return confirmed ? null : DECLINED_REASON;
  }
}
