import { audit } from "../audit/audit";
import { env } from "cloudflare:workers";
import { SERVICES } from "../tenant/services";
import { forService, forTenant } from "../db/for-tenant";
import type { Route } from "../db/router";
import { readSettings } from "../settings/settings";
import { currentRole, type Role } from "../tenant/tenant";
import { routeFromSharedDatabase } from "../tenant/tier";
import type { Db } from "../db/client";
import {
  type ApprovalEvent,
  CONFIRMATION_STEP,
  CONFIRMATION_TIMEOUT,
  ConfirmationEventSchema,
  needsConfirmation,
  type OrdersPage,
  type PageCursor,
  REPORT_LIMITS,
  type ReportLine,
  type ReportParams,
  type ReportSize,
  type ReportTotals,
} from "./params";
import { markPublished, noteSize, type Outcome, noteStep, recordOutcome } from "./store";

// The database work of the generate_sales_report Workflow's steps
// (src/reports/workflow.ts), as plain functions so the tests can call each
// one directly, as many times as they like, the way a retry would.
//
// Every function gets the company and person ONLY from the params' tenant
// envelope, which the starting tool built from the verified token, and every
// query runs through forTenant: the tenant router picks the company's
// database, and row-level security shows only that company's rows.
//
// WHY EACH STEP IS SAFE TO RUN AGAIN (idempotent)
// - Every step first notes its name in report_runs.current_step (for the
//   status tool). It sets an absolute value, so writing it twice is the same
//   as writing it once. It also proves the run is this person's run in this
//   company: if no such run is recorded, the step refuses.
// - checkAccess otherwise only reads. Running it twice reads twice.
// - measureReport counts, and sets the size it found: an absolute value again.
// - checkConfirmation and checkNoAnswer only read, apart from the step's name.
// - readOrdersPage only reads, from a fixed starting point (its cursor) with
//   a fixed sort order, so it returns the same lines each time while the
//   data is unchanged. Once a page step succeeds, the Workflow saves its
//   result and never runs it again, so later runs of the instance all see
//   the same pages even if orders change meanwhile.
// - computeTotals (src/reports/totals.ts) is arithmetic over saved pages.
// - saveReport writes ONE row keyed by (org_id, report_id), the run's own ID,
//   with INSERT ... ON CONFLICT DO UPDATE. A retry after a failure, or after
//   a success whose result was lost, writes the same values to the same row.
//   There is never a second copy, and never half a report: it is one
//   statement in one transaction.
// - publishReport sets published_at and approved_by only while they are
//   NULL, and records the outcome only while it is NULL, in one transaction.
//   A retry finds the report already published and changes nothing.
// - endRun records refused or expired only while no outcome is recorded, so
//   the first way a run ended is the one that stays.

/** The person can't have this report any more. Not worth a retry: the Workflow stops. */
export class ReportRefused extends Error {}

/** Dependencies the steps look up, as parameters so tests can give fixed ones. */
export type ReportDeps = {
  lookupRoute: (orgId: string) => Promise<Route>;
  lookupRole: (userId: string, orgId: string) => Promise<Role | null>;
};

export const defaultReportDeps = (): ReportDeps => ({
  lookupRoute: routeFromSharedDatabase,
  lookupRole: (userId, orgId) => currentRole(env.DB, userId, orgId),
});

/** Who may have a sales report: any current member of the company, admin or not. */
export function mayReport(role: Role | null): role is Role {
  return role !== null;
}

// Re-checked in D1 every time, never trusted from when the run started: the
// person may have been removed from the company since (AGENTS.md, Authority
// at run time).
async function requireMember(p: ReportParams, deps: ReportDeps): Promise<Role> {
  const role = await deps.lookupRole(p.tenant.userId, p.tenant.orgId);
  if (!mayReport(role)) {
    throw new ReportRefused("Stopped: the person who asked for this report is no longer a member of the company. Nothing was saved.");
  }
  return role;
}

// ---------------------------------------------------------------------------
// Step "check access"
// ---------------------------------------------------------------------------

const NOT_RECORDED = "Stopped: this report run isn't recorded for this person in this company, or it was cancelled. Nothing was saved.";

// Notes the step, inside the step's own transaction, and refuses a run that
// start_sales_report didn't record for this company and person.
async function note(db: Db, p: ReportParams, step: string): Promise<void> {
  if (!(await noteStep(db, p.tenant.orgId, p.reportId, p.tenant.userId, step))) throw new ReportRefused(NOT_RECORDED);
}

export async function checkAccess(p: ReportParams, deps: ReportDeps = defaultReportDeps()): Promise<{ role: Role }> {
  const role = await requireMember(p, deps);
  const route = await deps.lookupRoute(p.tenant.orgId);
  await forTenant({ orgId: p.tenant.orgId, database: route.database }, (db) => note(db, p, "check access"));
  return { role };
}

// ---------------------------------------------------------------------------
// Step "measure report" (step 14)
// ---------------------------------------------------------------------------

/** Counts what the run would read, before it reads it. */
export async function measureReport(p: ReportParams, deps: ReportDeps = defaultReportDeps()): Promise<ReportSize> {
  const { orgId } = p.tenant;
  await requireMember(p, deps);
  const route = await deps.lookupRoute(orgId);
  return forTenant({ orgId, database: route.database }, async (db) => {
    await note(db, p, "measure report");
    const { rows } = await db.query<ReportSize>(
      `SELECT count(DISTINCT o.order_id)::int AS orders, count(*)::int AS lines,
              min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
       FROM order_items oi
       JOIN orders o ON o.org_id = oi.org_id AND o.order_id = oi.order_id
       WHERE oi.org_id = $1 AND o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($3::int + 1, 1, 1)`,
      [orgId, p.year, p.toYear ?? p.year],
    );
    const size = rows[0]!;
    const most = REPORT_LIMITS.maxPages * REPORT_LIMITS.linesPerPage;
    // Said now, so nobody is asked to confirm a report that can't be made.
    if (size.lines > most) {
      throw new ReportRefused(`Stopped: this report would read ${size.lines} order lines, and one report can read ${most}. Nothing was saved. Ask for a shorter period.`);
    }
    await noteSize(db, orgId, p.reportId, size);
    // The run's next step is then the wait for the person's answer. Noted here,
    // in the same transaction, because a waiting run runs no code.
    if (needsConfirmation(p)) await note(db, p, CONFIRMATION_STEP);
    return size;
  });
}

// ---------------------------------------------------------------------------
// Steps "check confirmation" and "check no answer" (step 14)
// ---------------------------------------------------------------------------

export const DECLINED_REASON = "Cancelled: the person who asked for this report chose not to go ahead. Nothing was saved.";
export const NO_ANSWER_REASON = `Cancelled: nobody confirmed this report within ${CONFIRMATION_TIMEOUT}. Nothing was saved. Start it again if it is still needed.`;

/**
 * Checks the answer to "this covers more than a year, go ahead?". Returns
 * whether to go ahead. Refuses an answer that isn't from the company and
 * person the run is for, or whose person has left the company since: the run
 * may have waited a day, so what was true when it started proves nothing.
 */
export async function checkConfirmation(p: ReportParams, answer: unknown, deps: ReportDeps = defaultReportDeps()): Promise<{ confirmed: boolean }> {
  const checked = ConfirmationEventSchema.safeParse(answer);
  if (!checked.success) throw new ReportRefused("Stopped: the answer about this report's size couldn't be read. Nothing was saved.");
  const from = checked.data.tenant;
  if (from.orgId !== p.tenant.orgId || from.userId !== p.tenant.userId) {
    throw new ReportRefused("Stopped: the answer about this report's size didn't come from the person who asked for the report. Nothing was saved.");
  }
  await requireMember(p, deps);
  const route = await deps.lookupRoute(p.tenant.orgId);
  await forTenant({ orgId: p.tenant.orgId, database: route.database }, (db) => note(db, p, "check confirmation"));
  return { confirmed: checked.data.confirmed };
}

/** Why nobody answered: the person may have been removed meanwhile, and then couldn't. */
export async function checkNoAnswer(p: ReportParams, deps: ReportDeps = defaultReportDeps()): Promise<void> {
  await requireMember(p, deps);
}

// ---------------------------------------------------------------------------
// Step "read orders page N"
// ---------------------------------------------------------------------------

type LineRow = {
  order_id: number;
  product_id: number;
  product: string;
  customer_id: number;
  customer: string;
  month: number;
  quantity: number;
  cents: string;
};

// One page of the period's order lines, after the cursor, sorted by
// (order_id, product_id): order_items' own key, so the sort is total and a
// page never skips or repeats a line. Keyset paging (WHERE (a, b) > (x, y))
// rather than OFFSET, so a late page costs the same as the first.
// The revenue is worked out in Postgres, in cents, from the price the
// customer actually paid (order_items.unit_price), never today's list price.
export async function readOrdersPage(
  p: ReportParams,
  after: PageCursor | null,
  deps: ReportDeps = defaultReportDeps(),
  limit: number = REPORT_LIMITS.linesPerPage,
  step = "read orders",
): Promise<OrdersPage> {
  const { orgId } = p.tenant;
  // Before every page: someone removed halfway through gets no more of the
  // company's orders read into their run.
  await requireMember(p, deps);
  const route = await deps.lookupRoute(orgId);
  const rows = await forTenant({ orgId, database: route.database }, async (db) => {
    await note(db, p, step);
    return (
      await db.query<LineRow>(
        `SELECT oi.order_id, oi.product_id, pr.name AS product, o.customer_id, cu.name AS customer,
                ((extract(year FROM o.order_date) - $2::int) * 12 + extract(month FROM o.order_date))::int AS month, oi.quantity,
                round(oi.quantity * oi.unit_price * 100)::bigint::text AS cents
         FROM order_items oi
         JOIN orders o     ON o.org_id = oi.org_id AND o.order_id = oi.order_id
         JOIN products pr  ON pr.org_id = oi.org_id AND pr.product_id = oi.product_id
         JOIN customers cu ON cu.org_id = o.org_id AND cu.customer_id = o.customer_id
         WHERE oi.org_id = $1
           AND o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($6::int + 1, 1, 1)
           AND (oi.order_id, oi.product_id) > ($3, $4)
         ORDER BY oi.order_id, oi.product_id
         LIMIT $5`,
        [orgId, p.year, after?.orderId ?? 0, after?.productId ?? 0, limit, p.toYear ?? p.year],
      )
    ).rows;
  });

  const products: Record<string, string> = {};
  const customers: Record<string, string> = {};
  const lines: ReportLine[] = rows.map((r) => {
    products[r.product_id] = r.product;
    customers[r.customer_id] = r.customer;
    return { o: r.order_id, m: r.month, p: r.product_id, c: r.customer_id, q: r.quantity, r: Number(r.cents) };
  });
  const last = rows[rows.length - 1];
  // A full page may have more after it; a short one was the last.
  const next = rows.length === limit && last ? { orderId: last.order_id, productId: last.product_id } : null;
  return { lines, products, customers, next };
}

// ---------------------------------------------------------------------------
// Step "save report"
// ---------------------------------------------------------------------------

export type SavedReport = { reportId: string; savedAt: string };

export async function saveReport(
  p: ReportParams,
  totals: ReportTotals,
  read: { lines: number; pages: number },
  deps: ReportDeps = defaultReportDeps(),
): Promise<SavedReport> {
  const { orgId, userId } = p.tenant;
  // Right before the write, not only at the start: the run may have taken a
  // while, and a removed member must not get a new report saved for them.
  await requireMember(p, deps);
  const route = await deps.lookupRoute(orgId);
  const saved = await forTenant({ orgId, database: route.database }, async (db) => {
    await note(db, p, "save report");
    const { currency } = await readSettings(db, orgId);
    // The WHERE on the update: a report ID can only ever be saved again for
    // the same person. (Report IDs are random UUIDs made by the tool, so this
    // should never happen; if it did, the save refuses rather than hand one
    // person's report row to another.)
    const { rows } = await db.query<{ saved_at: string }>(
      `INSERT INTO sales_reports (org_id, report_id, requested_by, year, totals, lines_read, pages_read)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       ON CONFLICT (org_id, report_id) DO UPDATE
         SET totals = EXCLUDED.totals, lines_read = EXCLUDED.lines_read,
             pages_read = EXCLUDED.pages_read, saved_at = now()
         WHERE sales_reports.requested_by = EXCLUDED.requested_by AND sales_reports.year = EXCLUDED.year
       RETURNING to_char(saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS saved_at`,
      [orgId, p.reportId, userId, p.year, JSON.stringify({ ...totals, currency }), read.lines, read.pages],
    );
    const row = rows[0];
    if (!row) throw new ReportRefused("Stopped: this report ID already belongs to another report. Nothing was saved.");
    // Saved: the run's next step is the wait for an admin's approval. Noted
    // here, in the same transaction, because a waiting run runs no code.
    await note(db, p, "wait for approval");
    return { reportId: p.reportId, savedAt: row.saved_at };
  });
  await audit(route.database, { orgId, actor: userId, app: null, action: "job.save_report", result: "ok", requestId: p.tenant.requestId });
  return saved;
}

// ---------------------------------------------------------------------------
// Step "publish report"
// ---------------------------------------------------------------------------

/** Who may approve a report: an admin of the company (the step 4 role). */
export function mayApprove(role: Role | null): role is "admin" {
  return role === "admin";
}

export type Published = { approvedBy: string; publishedAt: string };

export async function publishReport(p: ReportParams, approval: ApprovalEvent, deps: ReportDeps = defaultReportDeps()): Promise<Published> {
  const { orgId } = p.tenant;
  // Both re-checked in D1 right before publishing, never trusted from when
  // the approval was sent or the run started: either person may have been
  // removed or demoted while the run waited.
  const approverRole = await deps.lookupRole(approval.approverId, orgId);
  if (!mayApprove(approverRole)) {
    throw new ReportRefused(
      approverRole === null
        ? "Refused: the person who approved this report is no longer a member of the company, so it wasn't published."
        : "Refused: the person who approved this report is no longer a company admin, so it wasn't published.",
    );
  }
  const starterRole = await deps.lookupRole(p.tenant.userId, orgId);
  if (!mayReport(starterRole)) {
    throw new ReportRefused("Refused: the person who asked for this report is no longer a member of the company, so it wasn't published.");
  }
  const route = await deps.lookupRoute(orgId);
  const published = await forTenant({ orgId, database: route.database }, async (db) => {
    await note(db, p, "publish report");
    const done = await markPublished(db, orgId, p.reportId, approval.approverId);
    if (!done) throw new ReportRefused("Refused: this run has no saved report to publish.");
    await recordOutcome(db, orgId, p.reportId, "published", null);
    return { approvedBy: done.approved_by, publishedAt: done.published_at };
  });
  await audit(route.database, { orgId, actor: approval.approverId, app: null, action: "job.publish_report", result: "ok", requestId: p.tenant.requestId });
  return published;
}

// ---------------------------------------------------------------------------
// Steps "record refusal", "record expiry" and "record cancellation"
// ---------------------------------------------------------------------------

/**
 * Records that a run ended without publishing (or, for cancelled, without saving), and why.
 * Nobody is behind this: the person may have just lost the right, or never
 * answered. So it runs as its own service, which can write an outcome and nothing else.
 */
export async function endRun(
  p: ReportParams,
  outcome: Exclude<Outcome, "published">,
  reason: string,
  deps: Pick<ReportDeps, "lookupRoute"> = defaultReportDeps(),
): Promise<void> {
  const route = await deps.lookupRoute(p.tenant.orgId);
  await forService(SERVICES.reportRecords, { orgId: p.tenant.orgId, database: route.database }, (db) => recordOutcome(db, p.tenant.orgId, p.reportId, outcome, reason));
  await audit(route.database, { orgId: p.tenant.orgId, actor: SERVICES.reportRecords.id, app: null, action: "job.end_report", result: "ok", requestId: p.tenant.requestId });
  console.log(JSON.stringify({ event: "report_ended", outcome, reportId: p.reportId, orgId: p.tenant.orgId, requestId: p.tenant.requestId, runsAs: SERVICES.reportRecords.id }));
}
