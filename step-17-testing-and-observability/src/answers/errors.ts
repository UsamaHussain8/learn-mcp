import type { AuditResult } from "../audit/audit";
import { safeLogFields } from "../safe-log";

export { safeLogFields };

// Every failure a tool reports goes through here, so the model always gets
// isError: true with a sentence that says what went wrong and what to do next,
// instead of an exception that ends the call with an opaque protocol error.

/** Where a tool's answer says how it ended, for the audit log. Removed before the answer leaves (src/audit/calls.ts). */
export const RESULT_KEY = "stockroom/result";
/** And what kind of error it was, for the tool-call log line. Removed in the same place. */
export const ERROR_KEY = "stockroom/error-type";

// What kind of error ended a tool call (OBSERVABILITY.md says what to do about
// each). Fixed words, so they can be counted and filtered, and never hold data.
export type ErrorType =
  | "invalid_arguments" // stopped by the tool's schema
  | "unknown_tool"
  | "missing_scope" // the person hasn't allowed this app to do that
  | "not_allowed" // the person's role doesn't allow it
  | "rate_limited"
  | "rule_broken" // a business rule: no such customer, an empty draft, ...
  // From here on, something of ours broke.
  | "database" // Neon or Hyperdrive
  | "directory" // the sign-in database (D1): members and companies
  | "user_state" // the user's Durable Object: draft, limits, confirmations
  | "embeddings" // Workers AI
  | "queue"
  | "workflow"
  | "unexpected"; // the tool threw: a bug

const USUAL: Record<Exclude<AuditResult, "ok" | "asked">, ErrorType> = {
  refused: "rule_broken",
  denied: "not_allowed",
  rate_limited: "rate_limited",
  failed: "unexpected",
};

// result: what the audit log calls this. "refused" (a wrong argument, a rule
// broken, a confirmation that isn't valid) unless the caller says otherwise.
// errorType: say which part broke when result is "failed".
export function toolError(text: string, result: Exclude<AuditResult, "ok" | "asked"> = "refused", errorType: ErrorType = USUAL[result]) {
  return { isError: true as const, content: [{ type: "text" as const, text }], _meta: { [RESULT_KEY]: result, [ERROR_KEY]: errorType } };
}

// For a database call that failed: Neon unreachable, a compute waking up, a
// dropped connection. Details go to the Worker's logs (see safeLogFields), and
// the model gets a sentence with no rows, no SQL and no other company's data.
export function databaseError(tool: string, err: unknown) {
  console.error(JSON.stringify({ event: "database_error", tool, ...safeLogFields(err) }));
  return toolError(`The sales database couldn't answer ${tool} just now. Try the same call again in a moment.`, "failed", "database");
}

// The 403-style answer an admin-only tool gives a member. The role was read
// from the membership table on this very request (src/tenant/tenant.ts), so a
// demoted admin gets this on their next call.
export function adminOnly(what: string) {
  return toolError(
    `403 Forbidden: only company admins can ${what}, and you are a member. Ask an admin of your company to do it, or to make you an admin.`,
    "denied",
  );
}
