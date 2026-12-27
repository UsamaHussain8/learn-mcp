import { env } from "cloudflare:workers";
import { dataResult } from "../answers/untrusted";
import { inSpan, whose } from "../spans";
import { plain } from "../text";
import { forTenant } from "../db/for-tenant";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields } from "../answers/errors";
import { CONFIRMATION_STEP, REPORT_LIMITS, type ReportTotals, yearsLabel } from "./params";
import { type ReportStatus, STATUSES, type Summary } from "./shapes";
import { readReport, readRun, type RunRecord, type SavedReportRecord } from "./store";

export { type ReportStatus, ReportStatusOutput } from "./shapes";

// How far one of the user's sales report runs has got. One place, used by
// get_report_status (step 13) and by the MCP task of the same run (step 14,
// src/reports/task-store.ts), so the two can't disagree.
//
// Whose run it is comes from Neon, not from the Workflow engine: the engine
// would give any run's status to anyone holding its ID, so loadReport first
// finds the run in report_runs, for the caller's company (row-level security)
// and the caller themselves (requested_by), and only then asks the engine
// about it. A run ID of a colleague's or another company's gets the same
// answer as a made-up one.
//
// The run's own records in Neon (its outcome, its saved report) are the
// truth about how it ended. The engine adds what only it knows: whether a
// run still in progress is running, waiting or has crashed.

type Status = (typeof STATUSES)[number];
const ENDED = new Set<Status>(["complete", "errored", "terminated"]);

/**
 * What the Workflow engine says about a run. `missing` is true only when the
 * engine answered that it has no such run (it never started, or it ended over
 * 3 days ago). "unknown" without it means the engine couldn't say just now,
 * which tells us nothing about the run.
 */
export type EngineStatus = { status: Status; error: string | null; missing: boolean };

export type LoadedReport = { run: RunRecord; saved: SavedReportRecord | null; engine: EngineStatus };

// Only the Workflow's own messages are worded for users. Any other error (a
// database message, a stack) stays in the logs.
function safeError(message: string | undefined): string | null {
  if (!message) return null;
  // The engine's copy of an error may carry a prefix ("Error: NonRetryableError: ...").
  const ours = /(?:^|: )((?:Stopped|Refused|Expired|Cancelled): .*|This report has more than .*)$/s.exec(message);
  if (ours?.[1]) return ours[1].slice(0, 300);
  return "A step of the report failed after all its retries. Start the report again; if it keeps failing, the logs have the details.";
}

// By month up to 3 years, then by year, so a long report's answer stays small.
function trendOf(t: ReportTotals): Summary["trend"] {
  if (t.by_month.length <= 36) return t.by_month.map(({ month, revenue }) => ({ period: month, revenue }));
  const years = new Map<string, number>();
  // Added up in cents, so no rounding error builds up.
  for (const m of t.by_month) years.set(m.month.slice(0, 4), (years.get(m.month.slice(0, 4)) ?? 0) + Math.round(m.revenue * 100));
  return [...years].map(([period, cents]) => ({ period, revenue: cents / 100 }));
}

function summarize(saved: SavedReportRecord): Summary {
  const t: ReportTotals = saved.totals;
  const best = [...t.by_month].sort((a, b) => b.revenue - a.revenue)[0];
  return {
    orders: t.overall.orders,
    units: t.overall.units,
    revenue: t.overall.revenue,
    best_month: best && best.revenue > 0 ? best.month : null,
    top_product: t.by_product[0]?.name ?? null,
    top_customer: t.by_customer[0]?.name ?? null,
    currency: t.currency ?? null,
    trend: trendOf(t),
    top_products: t.by_product.slice(0, 5).map(({ name, revenue }) => ({ name, revenue })),
    top_customers: t.by_customer.slice(0, 5).map(({ name, revenue }) => ({ name, revenue })),
    saved_at: saved.saved_at,
    published_at: saved.published_at,
  };
}

function asText(o: ReportStatus): string {
  const name = `The ${yearsLabel(o.year, o.to_year)} sales report (${o.report_id})`;
  const numbers = o.summary
    ? ` ${o.summary.orders} orders, ${o.summary.units} units, revenue ${o.summary.revenue.toFixed(2)}.` +
      (o.summary.best_month ? ` Best month ${o.summary.best_month}.` : "") +
      (o.summary.top_product ? ` Top product: ${plain(o.summary.top_product)}.` : "") +
      (o.summary.top_customer ? ` Top customer: ${plain(o.summary.top_customer)}.` : "")
    : "";
  if (o.outcome === "published") return `${name} is published.${numbers}`;
  if (o.outcome) return `${name} was ${o.outcome}. ${o.error ?? ""}${numbers ? `\nSaved totals:${numbers}` : ""}`.trim();
  if (o.awaiting_approval) return `${name} is saved and waiting for a company admin to approve it with approve_report.${numbers}`;
  if (o.finished) return `${name} has ${o.status}. ${o.error ?? ""}`.trim();
  if (o.current_step === CONFIRMATION_STEP) {
    return `${name} covers more than a year, so it is waiting for the user to confirm it in the form their client shows for this task. Nothing more happens until they answer.`;
  }
  return `${name} is ${o.status}${o.current_step ? `, on step "${o.current_step}".` : "."} It is still running in the background; check again in a little while.`;
}

/**
 * How far a run that hasn't saved yet has got, in words and as a percentage:
 * the task's status message, and the TaskStatus widget's bar. Each step counts
 * the same, and most steps are pages of orders, so the bar moves with the
 * reading. It says how much is finished, not how much time is left.
 */
export function progressOf(run: RunRecord): { message: string; percent: number } {
  // The last page is the first one that isn't full, so an exact multiple needs one more.
  const pages = run.size ? Math.floor(run.size.lines / REPORT_LIMITS.linesPerPage) + 1 : null;
  // Check access, count, each page, total and save.
  const steps = (pages ?? 1) + 3;
  const at = (message: string, done: number) => ({ message, percent: Math.min(99, Math.round((100 * done) / steps)) });
  const page = Number(/^read orders page (\d+)$/.exec(run.current_step ?? "")?.[1] ?? 0);
  if (page) return at(`Reading orders: page ${page}${pages && pages >= page ? ` of ${pages}` : ""}`, 1 + page);
  switch (run.current_step) {
    case null:
      return at("Starting", 0);
    case "check access":
      return at("Checking access", 0);
    case "measure report":
      return at("Counting the orders", 1);
    case CONFIRMATION_STEP:
      return at("Waiting for you to confirm the size of this report", 2);
    case "check confirmation":
      return at("Checking your answer", 2);
    case "save report":
      return at("Saving the report", 2 + (pages ?? 1));
    default:
      return at(`Step: ${run.current_step}`, 0);
  }
}

/** Puts the run's records and the engine's status together into one answer. */
export function describeRun(run: RunRecord, saved: SavedReportRecord | null, engine: Pick<EngineStatus, "status" | "error">): ReportStatus {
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
    to_year: run.to_year,
    status,
    finished,
    outcome: run.outcome,
    awaiting_approval: awaiting,
    awaiting_confirmation: !finished && !saved && run.current_step === CONFIRMATION_STEP,
    progress: finished || saved ? null : progressOf(run),
    current_step: run.current_step,
    error,
    created_at: run.created_at,
    summary: saved ? summarize(saved) : null,
  };
}

/** The answer a tool gives about a run: the same words and numbers everywhere. */
export function reportResult(status: ReportStatus) {
  return dataResult(asText(status), status);
}

async function askEngine(tenant: Tenant, reportId: string): Promise<EngineStatus> {
  try {
    const s = await inSpan("workflow.status", { ...whose(tenant), "stockroom.report_id": reportId }, async () => (await env.SALES_REPORTS.get(reportId)).status());
    const status = s.status === "waitingForPause" ? "paused" : (STATUSES as readonly string[]).includes(s.status) ? (s.status as Status) : "unknown";
    return { status, error: safeError(s.error?.message), missing: false };
  } catch (err) {
    console.error(JSON.stringify({ event: "report_status_unavailable", reportId, orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
    // The engine's "no such run" is instance.not_found. Anything else is a passing failure.
    const missing = err instanceof Error && /not[_ ]found/i.test(err.message);
    return { status: "unknown", error: null, missing };
  }
}

/**
 * One of the caller's own runs (their newest if reportId is null), or null if
 * they have no such run. Throws if the database can't be read.
 */
export async function loadReport(tenant: Tenant, reportId: string | null): Promise<LoadedReport | null> {
  // First, which run, from Neon: only a run that is the caller's goes on.
  const run = await forTenant(tenant, (db) => readRun(db, tenant.orgId, tenant.userId, reportId));
  if (!run) return null;
  // Then the engine, for this run we know is the caller's.
  const engine = await askEngine(tenant, run.report_id);
  // Last, the run's records again, read AFTER the engine's status. A step
  // commits its writes before the engine marks it done, so if the engine
  // says the run has ended, these reads see everything it wrote. Read
  // before, they could miss the last step's writes (a run that is
  // "complete" with no outcome yet).
  const fresh = await forTenant(tenant, async (db) => ({
    run: await readRun(db, tenant.orgId, tenant.userId, run.report_id),
    saved: await readReport(db, tenant.orgId, tenant.userId, run.report_id),
  }));
  return { run: fresh.run ?? run, saved: fresh.saved, engine };
}
