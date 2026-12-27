import type { Db } from "../db/client";

// The imports table (db/migrations/0013_order_imports.sql). Every function
// runs inside a forTenant transaction, so row-level security applies, and
// names the company as $1, from the verified token or the message's envelope.

export async function recordImport(
  db: Db,
  orgId: string,
  imp: { importId: string; startedBy: string; rowsTotal: number; messagesTotal: number; fingerprint?: string },
): Promise<void> {
  await db.query(
    `INSERT INTO imports (org_id, import_id, started_by, rows_total, messages_total, fingerprint)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [orgId, imp.importId, imp.startedBy, imp.rowsTotal, imp.messagesTotal, imp.fingerprint ?? null],
  );
}

// The day (UTC) this company last imported a file with the same lines, or null.
// Whoever imported it: a colleague's copy saves the orders twice just the same.
// An import counts if it saved something or may still do so: a file whose every
// line failed can be corrected or sent again without doubling anything.
export async function lastImportedOn(db: Db, orgId: string, fingerprint: string): Promise<string | null> {
  const { rows } = await db.query<{ day: string }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day
     FROM imports
     WHERE org_id = $1 AND fingerprint = $2 AND (rows_done > 0 OR status IN ('queued', 'running'))
     ORDER BY created_at DESC
     LIMIT 1`,
    [orgId, fingerprint],
  );
  return rows[0]?.day ?? null;
}

// For an import whose messages couldn't all be put on the queue. The consumer
// skips the messages of a failed import, so nothing from it is half-saved.
export async function markImportFailed(db: Db, orgId: string, importId: string, reason: string): Promise<void> {
  await db.query(
    `UPDATE imports SET status = 'failed', reason = $3, finished_at = now()
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, reason],
  );
}

export type ImportStatus = {
  import_id: string;
  status: "queued" | "running" | "finished" | "refused" | "failed";
  rows_total: number;
  rows_done: number;
  rows_failed: number;
  reason: string | null;
  created_at: string;
  finished_at: string | null;
};

export type FailedLine = { row: number; reason: string };

// One import of the caller's, or their newest if importId is null. Scoped by
// company (row-level security, and $1) AND by the person who started it ($2),
// so a user sees only their own imports, never a colleague's. An import ID
// that is someone else's, or another company's, looks exactly like one that
// doesn't exist.
export async function readImport(db: Db, orgId: string, userId: string, importId: string | null): Promise<ImportStatus | null> {
  // imports.created_at, with the table's name: a bare created_at would be the text
  // above, cut to seconds, and two rows from one second would tie.
  const { rows } = await db.query<ImportStatus>(
    `SELECT import_id::text, status, rows_total, rows_done, rows_failed, reason,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at,
            to_char(finished_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS finished_at
     FROM imports
     WHERE org_id = $1 AND started_by = $2 AND ($3::uuid IS NULL OR import_id = $3::uuid)
     ORDER BY imports.created_at DESC
     LIMIT 1`,
    [orgId, userId, importId],
  );
  return rows[0] ?? null;
}

// The failed lines of one import, in file order, a page at a time: the lines
// after afterRow, at most limit of them. The caller has already checked, with
// readImport, that the import is the user's own.
export async function readFailedLines(db: Db, orgId: string, importId: string, afterRow: number, limit: number): Promise<FailedLine[]> {
  const { rows } = await db.query<FailedLine>(
    `SELECT row, reason FROM import_rows
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed' AND row > $3
     ORDER BY row
     LIMIT $4`,
    [orgId, importId, afterRow, limit],
  );
  return rows;
}

export type ReasonCount = { reason: string; lines: number };

// The most common reasons lines of one import failed, for an import with many
// failures: the model gets "37 lines: unknown product" instead of 37 lines of
// text. The order reference and line number are taken out of each reason
// first, so the same mistake on different lines counts as one reason.
export async function commonFailureReasons(db: Db, orgId: string, importId: string, limit: number): Promise<ReasonCount[]> {
  const { rows } = await db.query<ReasonCount>(
    `SELECT left(r.reason, 200) AS reason, count(*)::int AS lines
     FROM (
       SELECT regexp_replace(regexp_replace(reason, '^Order .* wasn''t saved: ', ''), 'Line [0-9]+', 'A line') AS reason
       FROM import_rows
       WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ) r
     GROUP BY left(r.reason, 200)
     ORDER BY lines DESC, reason
     LIMIT $3`,
    [orgId, importId, limit],
  );
  return rows;
}
