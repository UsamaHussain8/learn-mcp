import type { AuditResult } from "../audit/audit";
import { safeLogFields } from "../safe-log";

export { safeLogFields };

// Every failure a tool reports goes through here, so the model always gets
// isError: true with a sentence that says what went wrong and what to do next,
// instead of an exception that ends the call with an opaque protocol error.

/** Where a tool's answer says how it ended, for the audit log. Removed before the answer leaves (src/audit/calls.ts). */
export const RESULT_KEY = "stockroom/result";

// result: what the audit log calls this. "refused" (a wrong argument, a rule
// broken, a confirmation that isn't valid) unless the caller says otherwise.
export function toolError(text: string, result: Exclude<AuditResult, "ok" | "asked"> = "refused") {
  return { isError: true as const, content: [{ type: "text" as const, text }], _meta: { [RESULT_KEY]: result } };
}

// For a database call that failed: Neon unreachable, a compute waking up, a
// dropped connection. Details go to the Worker's logs (see safeLogFields), and
// the model gets a sentence with no rows, no SQL and no other company's data.
export function databaseError(tool: string, err: unknown) {
  console.error(JSON.stringify({ tool, ...safeLogFields(err) }));
  return toolError(`The sales database couldn't answer ${tool} just now. Try the same call again in a moment.`, "failed");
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
