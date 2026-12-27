import { connectionStringFor, type DatabaseBinding } from "../db/router";
import { tracedTransaction } from "../db/traced";
import { safeLogFields } from "../safe-log";

// THE AUDIT LOG (step 16): who did what, for which company, when, and how it
// ended. One record per tool call, change to a task or subscription, and piece
// of background work that acts on a company's data.
//
// Each record goes to two places:
// - a row in audit_log (db/migrations/0020) in the company's own database. The
//   Worker may only add rows there: it can't read, change or delete one, so
//   a bug or an attacker using our code can't rewrite history.
// - a line in the Worker's logs, which is still there if the database isn't.
//
// WHAT IS NEVER IN IT: arguments, results, names, emails, tokens or error
// text. Only IDs, our own fixed words, and a time. So it needs no hiding, and
// there is no field that could carry a secret by accident.

export type AuditResult =
  | "ok" // done
  | "asked" // nothing done yet: the user is being asked to confirm
  | "denied" // the person or the app may not do this
  | "rate_limited"
  | "refused" // wrong arguments, a rule broken, a confirmation that isn't valid
  | "failed"; // something of ours broke

export type AuditRecord = {
  orgId: string;
  /** Who: a user ID, or a service's ID (src/tenant/services.ts) when no person is behind it. */
  actor: string;
  /** The app that called, such as Claude. Null for background work. */
  app: string | null;
  /** A tool's name, an MCP method, or "job." and the background work's name. */
  action: string;
  result: AuditResult;
  /** The same ID as in the logs. Background work keeps the ID of the request that started it. */
  requestId: string;
  durationMs?: number;
};

/** Writes one record. Never throws: what it describes has already happened. */
export async function audit(database: DatabaseBinding, r: AuditRecord): Promise<void> {
  logAudit(r);
  try {
    await tracedTransaction(database, connectionStringFor({ database }), { orgId: r.orgId, requestId: r.requestId }, (db) =>
      db.query(
        `INSERT INTO audit_log (org_id, actor, app, action, result, request_id, duration_ms)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [r.orgId, r.actor, r.app, r.action, r.result, r.requestId, r.durationMs ?? null],
      ),
    );
  } catch (err) {
    // The line above is then the only record. Alert on this one.
    console.error(JSON.stringify({ event: "audit_not_saved", orgId: r.orgId, requestId: r.requestId, ...safeLogFields(err) }));
  }
}

/** The log line alone, for a refusal so early that we don't know the company's database yet. */
export function logAudit(r: AuditRecord): void {
  console.log(JSON.stringify({ event: "audit", ...r }));
}
