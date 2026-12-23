import type { Db } from "../db/client";
import type { ReportTotals } from "./params";

// The report_runs and sales_reports tables (db/migrations/0015). Every
// function runs inside a forTenant transaction, so row-level security
// applies, and names the company as $1, from the verified token or the run's
// tenant envelope.

/** Records a run before it starts, so its owner is known before anything can ask about it. */
export async function recordRun(db: Db, orgId: string, run: { reportId: string; requestedBy: string; year: number }): Promise<void> {
  await db.query("INSERT INTO report_runs (org_id, report_id, requested_by, year) VALUES ($1, $2, $3, $4)", [
    orgId,
    run.reportId,
    run.requestedBy,
    run.year,
  ]);
}

// Notes the step a run has started. Called inside the step's own transaction,
// with the run's own company and person: a run ID that isn't this person's
// run in this company updates nothing, and the step refuses to go on.
// Setting an absolute value makes it safe to repeat on a retry.
export async function noteStep(db: Db, orgId: string, reportId: string, userId: string, step: string): Promise<boolean> {
  const { rowCount } = await db.query(
    "UPDATE report_runs SET current_step = $4 WHERE org_id = $1 AND report_id = $2 AND requested_by = $3",
    [orgId, reportId, userId, step.slice(0, 256)],
  );
  return (rowCount ?? 0) > 0;
}

export type RunRecord = {
  report_id: string;
  year: number;
  current_step: string | null;
  outcome: "published" | "refused" | "expired" | null;
  outcome_reason: string | null;
  created_at: string;
};

// One of the caller's runs, or their newest if reportId is null. Scoped by
// company (row-level security, and $1) AND by the person who asked ($2), so a
// run of a colleague's, or of another company's, looks exactly like one that
// doesn't exist.
export async function readRun(db: Db, orgId: string, userId: string, reportId: string | null): Promise<RunRecord | null> {
  const { rows } = await db.query<RunRecord>(
    `SELECT report_id::text, year, current_step, outcome, outcome_reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at
     FROM report_runs
     WHERE org_id = $1 AND requested_by = $2 AND ($3::uuid IS NULL OR report_id = $3::uuid)
     ORDER BY created_at DESC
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

export type Outcome = "published" | "refused" | "expired";

// Records how a run ended. Only the first outcome sticks (outcome IS NULL),
// so a retried step, or a second step after it, never changes what happened.
export async function recordOutcome(db: Db, orgId: string, reportId: string, outcome: Outcome, reason: string | null): Promise<void> {
  await db.query(
    "UPDATE report_runs SET outcome = $3, outcome_reason = $4 WHERE org_id = $1 AND report_id = $2 AND outcome IS NULL",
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

export type CompanyRun = { report_id: string; requested_by: string; year: number; current_step: string | null; outcome: Outcome | null };

// Any run of the caller's company, for an admin approving it. Row-level
// security and $1 keep it to the admin's own company: another company's run
// ID looks exactly like one that doesn't exist.
export async function readCompanyRun(db: Db, orgId: string, reportId: string): Promise<CompanyRun | null> {
  const { rows } = await db.query<CompanyRun>(
    "SELECT report_id::text, requested_by, year, current_step, outcome FROM report_runs WHERE org_id = $1 AND report_id = $2",
    [orgId, reportId],
  );
  return rows[0] ?? null;
}
