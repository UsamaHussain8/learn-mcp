import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep, type WorkflowStepConfig } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import {
  APPROVAL_EVENT,
  APPROVAL_TIMEOUT,
  type ApprovalEvent,
  ApprovalEventSchema,
  type OrdersPage,
  type PageCursor,
  REPORT_LIMITS,
  type ReportParams,
  ReportParamsSchema,
} from "./params";
import { checkAccess, endRun, publishReport, readOrdersPage, ReportRefused, saveReport } from "./steps";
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
// HOW A RUN ENDS
// - published: an admin approved it, and both people still had the right.
// - refused: someone lost the right (the starter left the company, or the
//   approver is no longer an admin); the reason is recorded in report_runs
//   and returned. The run itself completes: refusing is a result, not a crash.
// - expired: nobody approved it in time.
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
  outcome: "published" | "refused" | "expired";
  /** Why it was refused or expired; null when published. */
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
      await step.do("record refusal", DATABASE_STEP, () => endRun(params, "refused", reason));
      return { report_id: params.reportId, year: params.year, outcome: "refused", reason, orders: null, revenue: null, approved_by: null, published_at: null };
    }
  }

  private async report(params: ReportParams, step: WorkflowStep): Promise<ReportRunOutput> {
    // 1. Is the person still a member of the company? Read-only.
    await step.do("check access", DATABASE_STEP, () => noRetryIfRefused(() => checkAccess(params)));

    // 2. The year's order lines, one saved page at a time. Read-only.
    //    The loop is decided only by saved results (each page's `next`), so a
    //    replay walks exactly the same pages under the same names.
    const pages: OrdersPage[] = [];
    let cursor: PageCursor | null = null;
    for (let n = 1; ; n++) {
      if (n > REPORT_LIMITS.maxPages) {
        throw new NonRetryableError(
          `This year has more than ${REPORT_LIMITS.maxPages * REPORT_LIMITS.linesPerPage} order lines, more than one report can read.`,
        );
      }
      const after: PageCursor | null = cursor;
      const page: OrdersPage = await step.do(`read orders page ${n}`, DATABASE_STEP, () =>
        noRetryIfRefused(() => readOrdersPage(params, after, undefined, undefined, `read orders page ${n}`)),
      );
      pages.push(page);
      if (!page.next) break;
      cursor = page.next;
    }
    const lines = pages.reduce((sum, p) => sum + p.lines.length, 0);

    // 3. The totals by month, product and customer. Pure arithmetic over the
    //    saved pages, so it needs no retries and gives the same answer each time.
    const totals = await step.do("compute totals", { retries: { limit: 0, delay: 0 } }, async () => computeTotals(params.year, pages));

    // 4. Save the report for the person who asked, after checking again that
    //    they are still a member. An upsert keyed by the run's own ID.
    await step.do("save report", DATABASE_STEP, () => noRetryIfRefused(() => saveReport(params, totals, { lines, pages: pages.length })));

    // 5. Wait for a company admin's approval (approve_report). See WHILE IT
    //    WAITS above. A timeout throws; it is the only error this wait raises.
    // Typed as the shape approve_report sends, but checked below all the same.
    let approval: unknown;
    try {
      const received = await step.waitForEvent<ApprovalEvent>("wait for approval", { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT });
      approval = received.payload;
    } catch {
      await step.do("record expiry", DATABASE_STEP, () => endRun(params, "expired", EXPIRED_REASON));
      return { report_id: params.reportId, year: params.year, outcome: "expired", reason: EXPIRED_REASON, orders: totals.overall.orders, revenue: totals.overall.revenue, approved_by: null, published_at: null };
    }
    // The event's payload is input: check it like any other.
    const checked = ApprovalEventSchema.safeParse(approval);
    if (!checked.success) throw new ReportRefused("Refused: the approval for this report couldn't be read, so it wasn't published.");

    // 6. Publish, after re-checking in the database that the approver is still
    //    an admin and the starter is still a member.
    const published = await step.do("publish report", DATABASE_STEP, () => noRetryIfRefused(() => publishReport(params, checked.data)));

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
}
