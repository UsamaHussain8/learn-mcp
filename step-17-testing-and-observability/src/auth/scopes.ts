import { readRequestBody } from "@modelcontextprotocol/server";
import { createInsufficientScopeError } from "better-auth/oauth2";

// SCOPES (step 16): what the PERSON let this APP do on the consent page. They
// travel inside the access token. A scope only narrows what an app may do; it
// never gives a person more than their role allows. The role is still read
// from the database on every request (src/tenant/tenant.ts).
//
// Three levels, each needing the ones before it as well:
//   read   look at the company's sales data
//   write  also save orders, keep a draft, make reports, subscribe to events
//   admin  also manage people, settings, policies, imports and approvals
export const SCOPE = {
  read: "stockroom:read",
  write: "stockroom:write",
  admin: "stockroom:admin",
} as const;

// Every scope an app may ask for. The first four are OAuth's own: openid,
// profile and email say who signed in, and offline_access gives the app a
// refresh token, so people don't sign in again every hour.
export const SCOPES: string[] = ["openid", "profile", "email", "offline_access", SCOPE.read, SCOPE.write, SCOPE.admin];

// What a 401 tells an app to ask for first: reading, and staying signed in. The
// first tool that needs more answers 403 and names the scopes to add, so an
// app that only reads never holds a token that can write.
export const FIRST_SCOPES: string[] = [SCOPE.read, "offline_access"];

// The full set each level needs. A 403 names the WHOLE set, not only the
// missing one, because an app may forget scopes it was granted earlier.
export type Level = "read" | "write" | "admin";
export const LEVEL: Record<Level, readonly [string, ...string[]]> = {
  read: [SCOPE.read],
  write: [SCOPE.read, SCOPE.write],
  admin: [SCOPE.read, SCOPE.write, SCOPE.admin],
};

// What a refused app is told. Plain ASCII, no quotes: it goes in an HTTP header.
export const MISSING: Record<Level, string> = {
  read: "This connection may not read Stockroom data yet. Connect again and allow it.",
  write: "This connection may only read. To save orders, drafts, reports or subscriptions, connect again and allow changes.",
  admin: "This connection may not do admin work. To manage people, settings, policies, imports or approvals, connect again and allow it.",
};

// requireScopes guards tools, resources and prompts only (src/tools/scopes.ts).
// These methods change something too, so they need the write level: answering
// or cancelling a report's task, and starting or ending an event subscription.
export const WRITE_METHODS: ReadonlySet<string> = new Set(["tasks/update", "tasks/cancel", "events/subscribe", "events/unsubscribe"]);

// Throws the error requireMcpAuth turns into a 403 "insufficient_scope" when
// the request uses one of those methods without the write scope. It reads the
// body, not the Mcp-Method header, which older clients don't send.
// onRefused hears which method it was, for the audit log.
export async function requireWriteForMethods(request: Request, granted: readonly string[], onRefused: (method: string) => void): Promise<void> {
  if (request.method !== "POST" || LEVEL.write.every((s) => granted.includes(s))) return;
  let body: unknown;
  try {
    // Reads at most 4 MB, the most the MCP handler takes, so a huge request
    // can't fill the Worker's memory here.
    const read = await readRequestBody(request.clone());
    if (read.tooLarge) return; // The MCP handler refuses it (413).
    body = JSON.parse(read.text);
  } catch {
    return; // Not JSON: the MCP handler refuses it.
  }
  const messages = Array.isArray(body) ? body : [body];
  const refused = messages.map((m) => (m as { method?: unknown } | null)?.method).find((m): m is string => typeof m === "string" && WRITE_METHODS.has(m));
  if (refused) {
    onRefused(refused);
    throw createInsufficientScopeError([...LEVEL.write], MISSING.write);
  }
}
