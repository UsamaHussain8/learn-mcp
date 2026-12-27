import { tracing } from "cloudflare:workers";

// CUSTOM SPANS (step 17). A span is one timed piece of work inside a trace.
// Cloudflare already makes spans for the request, fetch, KV, D1, Durable
// Objects and queue sends. It can't see our Postgres transactions, and it
// doesn't know which company or request a piece of background work belongs to,
// so we add those here. OBSERVABILITY.md lists every span and how to read it.
//
// WHAT MAY GO ON A SPAN: the same as in a log line. IDs, counts and our own
// fixed words. Never SQL values, names, emails or error text.

export type SpanFacts = Record<string, string | number | boolean | undefined>;

/**
 * Runs work inside a span, which ends when work does. work may add facts it
 * only learns on the way. If work fails, the span gets an error.type and the
 * error goes on to the caller as before.
 */
export function inSpan<T>(name: string, facts: SpanFacts, work: (add: (more: SpanFacts) => void) => Promise<T>): Promise<T> {
  return tracing.enterSpan(name, async (span) => {
    span.setAttributes(facts);
    try {
      return await work((more) => void span.setAttributes(more));
    } catch (err) {
      // Not span.recordException(err): that would store the error's message,
      // and a Postgres message can repeat a row's values.
      span.setAttributes({ "error.type": errorWord(err) });
      span.setStatus({ code: "error" });
      throw err;
    }
  });
}

/** One safe word for an error: its code (23505, ECONNRESET) or its class name. Never its message. */
export function errorWord(err: unknown): string {
  if (!(err instanceof Error)) return "unknown";
  const { code } = err as Error & { code?: unknown };
  if (typeof code === "string" && /^[A-Z0-9_]{3,40}$/.test(code)) return code;
  return /^[A-Za-z]{1,40}$/.test(err.name) ? err.name : "Error";
}

type Envelope = { orgId: string; requestId?: string };

/** Which company and request a span belongs to. requestId joins a request's trace to its queue and workflow traces. */
export const whose = (t: Envelope): SpanFacts => ({ "stockroom.org_id": t.orgId, "stockroom.request_id": t.requestId });
