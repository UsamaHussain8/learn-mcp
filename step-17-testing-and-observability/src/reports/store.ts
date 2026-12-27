import type { Db } from "../db/client";
import type { ReportSize, ReportTotals } from "./params";

// The report_runs and sales_reports tables (db/migrations/0015 to 0017). Every
// function runs inside a forTenant transaction, so row-level security
// applies, and names the company as $1, from the verified token or the run's
// tenant envelope.

/** Records a run before it starts, so its owner is known before anything can ask about it. */
export async function recordRun(db: Db, orgId: string, run: { reportId: string; requestedBy: string; year: number; toYear?: number }): Promise<void> {
  await db.query("INSERT INTO report_runs (org_id, report_id, requested_by, year, to_year) VALUES ($1, $2, $3, $4, $5)", [
    orgId,
    run.reportId,
    run.requestedBy,
    run.year,
    run.toYear ?? null,
  ]);
}

// Notes the step a run has started. Called inside the step's own transaction,
// with the run's own company and person: a run ID that isn't this person's
// run in this company updates nothing, and the step refuses to go on.
// Setting an absolute value makes it safe to repeat on a retry (updated_at then
// says when the step was last tried, which is what a task's lastUpdatedAt means).
// A cancelled run updates nothing either, so a step still going when its run is
// cancelled stops here, in its own transaction, and writes nothing.
export async function noteStep(db: Db, orgId: string, reportId: string, userId: string, step: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "UPDATE report_runs SET current_step = $4, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND requested_by = $3 AND outcome IS DISTINCT FROM 'cancelled'",
    [orgId, reportId, userId, step.slice(0, 256)],
  );
  return (rowCount ?? 0) > 0;
}

/** Saves what the run would read, for the confirmation form and the progress message. */
export async function noteSize(db: Db, orgId: string, reportId: string, size: ReportSize): Promise<void> {
  await db.query("UPDATE report_runs SET size = $3::jsonb WHERE org_id = $1 AND report_id = $2", [orgId, reportId, JSON.stringify(size)]);
}

// Moves a run on from one step to another, only if it is still on the first.
export async function moveStep(db: Db, orgId: string, reportId: string, from: string, to: string): Promise<void> {
  await db.query(
    "UPDATE report_runs SET current_step = $4, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND current_step = $3 AND outcome IS NULL",
    [orgId, reportId, from, to],
  );
}

// Records one of the caller's runs as cancelled, unless it has already ended
// or saved its report. Returns whether it is cancelled now.
//
// "save report" updates the same row before it saves, so the row lock makes
// the two take turns: either the save commits first and this finds the report,
// or this commits first and the save stops (noteStep). Never both. The lock
// and the check are separate statements, so the check sees what committed
// while we waited for the lock.
export async function cancelRun(db: Db, orgId: string, userId: string, reportId: string, reason: string): Promise<boolean> {
  const { rows } = await db.query<{ outcome: Outcome | null }>(
    "SELECT outcome FROM report_runs WHERE org_id = $1 AND requested_by = $2 AND report_id = $3 FOR UPDATE",
    [orgId, userId, reportId],
  );
  if (!rows[0]) return false;
  if (rows[0].outcome) return rows[0].outcome === "cancelled";
  if (await readReport(db, orgId, userId, reportId)) return false;
  await recordOutcome(db, orgId, reportId, "cancelled", reason);
  return true;
}

export type RunRecord = {
  report_id: string;
  year: number;
  /** The last year covered; null for a report on one year. */
  to_year: number | null;
  size: ReportSize | null;
  current_step: string | null;
  outcome: Outcome | null;
  outcome_reason: string | null;
  created_at: string;
  updated_at: string;
};

// One of the caller's runs, or their newest if reportId is null. Scoped by
// company (row-level security, and $1) AND by the person who asked ($2), so a
// run of a colleague's, or of another company's, looks exactly like one that
// doesn't exist.
export async function readRun(db: Db, orgId: string, userId: string, reportId: string | null): Promise<RunRecord | null> {
  // report_runs.created_at, with the table's name: a bare created_at would be the text
  // above, cut to seconds, and two rows from one second would tie.
  const { rows } = await db.query<RunRecord>(
    `SELECT report_id::text, year, to_year, size, current_step, outcome, outcome_reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS updated_at
     FROM report_runs
     WHERE org_id = $1 AND requested_by = $2 AND ($3::uuid IS NULL OR report_id = $3::uuid)
     ORDER BY report_runs.created_at DESC
     LIMIT 1`,
    [orgId, userId, reportId],
  );
  return rows[0] ?? null;
}

export type SavedReportRecord = {
  totals: ReportTotals;
  lines_read: number;
  pages_read: number;
  saved_at: string;
  approved_by: string | null;
  published_at: string | null;
};

/** The saved report of one of the caller's runs, if it has finished. */
export async function readReport(db: Db, orgId: string, userId: string, reportId: string): Promise<SavedReportRecord | null> {
  const { rows } = await db.query<SavedReportRecord>(
    `SELECT totals, lines_read, pages_read, approved_by,
            to_char(saved_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS saved_at,
            to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
     FROM sales_reports
     WHERE org_id = $1 AND requested_by = $2 AND report_id = $3`,
    [orgId, userId, reportId],
  );
  return rows[0] ?? null;
}

/** cancelled (step 14): the run was stopped before it saved a report. */
export type Outcome = "published" | "refused" | "expired" | "cancelled";

// Records how a run ended. Only the first outcome sticks (outcome IS NULL),
// so a retried step, or a second step after it, never changes what happened.
export async function recordOutcome(db: Db, orgId: string, reportId: string, outcome: Outcome, reason: string | null): Promise<void> {
  await db.query(
    "UPDATE report_runs SET outcome = $3, outcome_reason = $4, updated_at = now() WHERE org_id = $1 AND report_id = $2 AND outcome IS NULL",
    [orgId, reportId, outcome, reason?.slice(0, 500) ?? null],
  );
}

// Marks a saved report published, once. A second call (a retry) finds it
// already published and changes nothing, so the first approver and time stay.
export async function markPublished(db: Db, orgId: string, reportId: string, approvedBy: string): Promise<{ approved_by: string; published_at: string } | null> {
  await db.query(
    "UPDATE sales_reports SET approved_by = $3, published_at = now() WHERE org_id = $1 AND report_id = $2 AND published_at IS NULL",
    [orgId, reportId, approvedBy],
  );
  const { rows } = await db.query<{ approved_by: string; published_at: string }>(
    `SELECT approved_by, to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS published_at
     FROM sales_reports WHERE org_id = $1 AND report_id = $2 AND published_at IS NOT NULL`,
    [orgId, reportId],
  );
  return rows[0] ?? null;
}

export type CompanyRun = { report_id: string; requested_by: string; year: number; to_year: number | null; current_step: string | null; outcome: Outcome | null };

// Any run of the caller's company, for an admin approving it. Row-level
// security and $1 keep it to the admin's own company: another company's run
// ID looks exactly like one that doesn't exist.
export async function readCompanyRun(db: Db, orgId: string, reportId: string): Promise<CompanyRun | null> {
  const { rows } = await db.query<CompanyRun>(
    "SELECT report_id::text, requested_by, year, to_year, current_step, outcome FROM report_runs WHERE org_id = $1 AND report_id = $2",
    [orgId, reportId],
  );
  return rows[0] ?? null;
}
