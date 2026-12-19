import { env } from "cloudflare:workers";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields, toolError } from "../tools/errors";
import { userStateFor } from "./user-state-stub";

// The rate limit for write tools (step 11): at most WRITE_CALLS_PER_MINUTE
// calls (20, set in cloudflare.config.ts) per signed-in user per company, in
// any rolling minute. Every tool that is not read-only calls checkWriteLimit
// first, before its role check and before it touches anything, so a refused
// call changes nothing. Read-only tools are never limited.
//
// The count lives in the user's own UserState Durable Object, not in the
// Worker's memory (each request may run on a different Worker, anywhere) and
// not in KV (which can be up to a minute stale, and has no "check and count"
// in one step). The object is named from the verified company and user, so a
// user can't spend someone else's limit, and the same person in two
// companies has a separate limit in each.

/** The limit when WRITE_CALLS_PER_MINUTE is missing or not a whole number. */
export const DEFAULT_WRITE_CALLS_PER_MINUTE = 20;

/** Reads the limit from its text setting, falling back to the default. */
export function writeLimitFrom(value: string | undefined): number {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_WRITE_CALLS_PER_MINUTE;
}

/**
 * Counts this write-tool call against the user's limit. Returns null if the
 * tool may go ahead, or the error result to return instead.
 */
export async function checkWriteLimit(tenant: Tenant, tool: string) {
  const limit = writeLimitFrom(env.WRITE_CALLS_PER_MINUTE);
  try {
    const slot = await userStateFor(tenant).takeWriteSlot(limit);
    if (slot.ok) return null;
    // Logged without the arguments: they can hold customer data.
    console.warn(JSON.stringify({ event: "rate_limited", tool, orgId: tenant.orgId, userId: tenant.userId, retryAfterSeconds: slot.retryAfterSeconds }));
    const time = slot.retryAt.slice(11, 19); // HH:MM:SS in UTC
    return toolError(
      `Rate limit reached: each user can make at most ${limit} changes a minute, and you have made ${limit} in the last minute. ` +
        `Nothing was done. Wait ${slot.retryAfterSeconds} second${slot.retryAfterSeconds === 1 ? "" : "s"} ` +
        `(until ${time} UTC), then call ${tool} again with the same arguments. Tools that only read, such as view_draft ` +
        "and list_orders, still work meanwhile. Tell the user if they are waiting.",
    );
  } catch (err) {
    // The object couldn't be reached (a rare platform error). Refuse rather
    // than skip the limit: a limit that turns off when something breaks is
    // not a limit.
    console.error(JSON.stringify({ event: "rate_limit_unavailable", tool, ...safeLogFields(err) }));
    return toolError(`The rate-limit check couldn't run just now, so nothing was done. Try ${tool} again in a moment.`);
  }
}
