import { env } from "cloudflare:workers";
import { safeLogFields, toolError } from "../answers/errors";
import type { Tenant } from "../tenant/tenant";
import type { RateKind } from "./user-state";
import { userStateFor } from "./user-state-stub";

// THE RATE LIMITS, per signed-in user per company, in any rolling minute. The
// numbers are settings in cloudflare.config.ts.
//
// - write (20, step 11): tools that change something, and event subscriptions.
//   Each calls checkWriteLimit first, before its role check and before it
//   touches anything, so a refused call changes nothing.
// - search (30, step 16): the two tools that search by meaning. Each search is
//   a call to Workers AI, which costs money.
// - request (120, step 16): every request to /mcp, whatever it asks for: reads,
//   lists, skills, and an app asking again and again how a task is going.
//   Counted in src/index.ts, before any database is touched.
//
// The counts live in the user's own UserState Durable Object, not in the
// Worker's memory (each request may run on a different Worker, anywhere) and
// not in KV (which can be up to a minute stale, and has no "check and count"
// in one step). The object is named from the verified company and user, so a
// user can't spend someone else's limit, and the same person in two
// companies has separate limits in each. Two apps of one person share them.

/** Each kind's setting, and its limit when that is missing or not a whole number. */
const LIMITS = {
  write: { setting: "WRITE_CALLS_PER_MINUTE", standard: 20 },
  search: { setting: "SEARCH_CALLS_PER_MINUTE", standard: 30 },
  request: { setting: "REQUESTS_PER_MINUTE", standard: 120 },
} as const satisfies Record<RateKind, { setting: keyof Env; standard: number }>;

type LimitSettings = Partial<Record<(typeof LIMITS)[RateKind]["setting"], string>>;

// The three settings by name, and never env itself, which also holds every
// secret (ARCHITECTURE.md, rule 3).
const limitSettings = (): LimitSettings => ({
  WRITE_CALLS_PER_MINUTE: env.WRITE_CALLS_PER_MINUTE,
  SEARCH_CALLS_PER_MINUTE: env.SEARCH_CALLS_PER_MINUTE,
  REQUESTS_PER_MINUTE: env.REQUESTS_PER_MINUTE,
});

/** The limit for one kind of call, read from its setting. */
export function limitFor(kind: RateKind, settings: LimitSettings = limitSettings()): number {
  const n = Number(settings[LIMITS[kind].setting]);
  return Number.isInteger(n) && n > 0 ? n : LIMITS[kind].standard;
}

const WHAT = {
  write: { noun: "changes", meanwhile: "Tools that only read, such as view_draft and list_orders, still work meanwhile." },
  search: { noun: "searches", meanwhile: "Other tools, such as list_orders and get_sales_summary, still work meanwhile." },
} as const;

// Counts this call against the user's limit. Returns null if the tool may go
// ahead, or the error result to return instead.
async function check(kind: "write" | "search", tenant: Tenant, tool: string) {
  const limit = limitFor(kind);
  try {
    const slot = await userStateFor(tenant).takeSlot(kind, limit);
    if (slot.ok) return null;
    // Logged without the arguments: they can hold customer data.
    console.warn(JSON.stringify({ event: "rate_limited", kind, tool, orgId: tenant.orgId, userId: tenant.userId, retryAfterSeconds: slot.retryAfterSeconds }));
    const time = slot.retryAt.slice(11, 19); // HH:MM:SS in UTC
    const { noun, meanwhile } = WHAT[kind];
    return toolError(
      `Rate limit reached: each user can make at most ${limit} ${noun} a minute, and you have made ${limit} in the last minute. ` +
        `Nothing was done. Wait ${slot.retryAfterSeconds} second${slot.retryAfterSeconds === 1 ? "" : "s"} ` +
        `(until ${time} UTC), then call ${tool} again with the same arguments. ${meanwhile} Tell the user if they are waiting.`,
      "rate_limited",
    );
  } catch (err) {
    // The object couldn't be reached (a rare platform error). Refuse rather
    // than skip the limit: a limit that turns off when something breaks is
    // not a limit.
    console.error(JSON.stringify({ event: "rate_limit_unavailable", kind, tool, ...safeLogFields(err) }));
    return toolError(`The rate-limit check couldn't run just now, so nothing was done. Try ${tool} again in a moment.`, "failed", "user_state");
  }
}

export const checkWriteLimit = (tenant: Tenant, tool: string) => check("write", tenant, tool);
export const checkSearchLimit = (tenant: Tenant, tool: string) => check("search", tenant, tool);

export type RequestSlot = { ok: true } | { ok: false; unavailable: true } | { ok: false; unavailable: false; limit: number; retryAfterSeconds: number };

/** Counts one request to /mcp. who comes from the verified token. */
export async function takeRequestSlot(who: Pick<Tenant, "orgId" | "userId">): Promise<RequestSlot> {
  const limit = limitFor("request");
  try {
    const slot = await userStateFor(who).takeSlot("request", limit);
    if (slot.ok) return { ok: true };
    console.warn(JSON.stringify({ event: "rate_limited", kind: "request", ...who, retryAfterSeconds: slot.retryAfterSeconds }));
    return { ok: false, unavailable: false, limit, retryAfterSeconds: slot.retryAfterSeconds };
  } catch (err) {
    console.error(JSON.stringify({ event: "rate_limit_unavailable", kind: "request", ...who, ...safeLogFields(err) }));
    return { ok: false, unavailable: true };
  }
}
