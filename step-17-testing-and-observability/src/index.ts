import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { answerChatGpt, isChatGpt } from "./auth/chatgpt";
import { FIRST_SCOPES, LEVEL, requireWriteForMethods } from "./auth/scopes";
import { authPage } from "./auth/pages";
import { logAudit } from "./audit/audit";
import { auditCall } from "./audit/calls";
import { handleDeadEventBatch, handleEventBatch, queueCatchUp } from "./events/publish";
import { handleDeadLetterBatch, handleImportBatch } from "./imports/consumer";
import { createServer } from "./server";
import { takeRequestSlot } from "./state/rate-limit";
import { grantedScopes, parseClaims, resolveTenant, tenantFromAuthInfo, toAuthInfo, withoutCredentials } from "./tenant/tenant";
import { safeLogFields } from "./answers/errors";

// The per-user Durable Object class (step 11). The runtime finds the class
// through the entry module's exports, and cloudflare.config.ts declares it
// under `exports` with SQLite storage.
export { UserState } from "./state/user-state";

// The generate_sales_report Workflow (step 13). Like UserState, the runtime
// finds the class through the entry module's exports, and cloudflare.config.ts
// declares it under `exports` with exports.workflow.
export { SalesReportWorkflow } from "./reports/workflow";

// Created once, when the Worker starts. It holds no request data: it only knows
// how to turn each request into a fresh server via the createServer factory.
// The factory gets the request's tenant context (see `mcp` below) and hands
// it to the server, so every tool knows which company it acts for, and who.
const handler: StatelessMcpHandler = createMcpHandler((ctx) => createServer(tenantFromAuthInfo(ctx.authInfo)), {
  route: "/mcp",
});

// JSON-RPC error for a valid token whose user has left the company.
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, { status: 403 });
}

// JSON-RPC error when the company's database can't be chosen right now.
function unavailable(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32603, message } }, { status: 503 });
}

// JSON-RPC error for a user who sent too many requests. Retry-After is the
// standard way to tell an app how long to wait.
function tooMany(limit: number, seconds: number): Response {
  const message = `Too many requests: each user can make ${limit} a minute. Nothing was done. Try again in ${seconds} seconds.`;
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, { status: 429, headers: { "Retry-After": String(seconds) } });
}

// This server's own address, and the only audience its tokens may name.
const RESOURCE = `${env.BETTER_AUTH_URL}/mcp`;

// /mcp behind a valid token. requireMcpAuth checks the token's signature
// against our own keys, its issuer, its audience (it must have been minted for
// this /mcp URL, not another server) and its expiry. With no token, or a bad
// one, it answers 401 with a WWW-Authenticate header whose resource_metadata
// points to /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find out where to sign the user in.
//
// Then what the token may do (step 16). There are three different refusals:
// - 401: we don't know who you are. Sign in (again).
// - 403 with error="insufficient_scope": the person didn't allow this app to do
//   that yet. The header names the scopes to ask them for.
// - 403 without it, or a tool's own "403 Forbidden" answer: the person
//   themselves may not do it. Signing in again won't help.
const mcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const verified = parseClaims(claims);
    // A token from our server without a company can't be used for tools.
    if (!verified) return forbidden("This token has no company or no expiry. Disconnect and connect again.");
    const requestId = crypto.randomUUID();
    // Every request counts, whatever it asks for, and before anything is read
    // from a database: a flood must be cheap to refuse.
    const slot = await takeRequestSlot({ orgId: verified.org_id, userId: verified.sub });
    if (!slot.ok) return slot.unavailable ? unavailable("The rate-limit check couldn't run just now. Try again in a moment.") : tooMany(slot.limit, slot.retryAfterSeconds);
    // The one place a tenant context is made, once per request (src/tenant/tenant.ts).
    // Membership is checked here, so a removed member is refused before any tool runs.
    let tenant;
    try {
      tenant = await resolveTenant(env.DB, verified, requestId);
    } catch (err) {
      // The company's database route couldn't be read (the shared database
      // is unreachable, or its tenants row is broken). Fail closed: no tool
      // runs, and no other database is tried in its place.
      console.error(JSON.stringify({ orgId: verified.org_id, step: "tenant route lookup", ...safeLogFields(err) }));
      return unavailable("Your company's data can't be reached just now. Try again in a moment.");
    }
    if (!tenant) {
      logAudit({ orgId: verified.org_id, actor: verified.sub, app: verified.azp, action: "request", result: "denied", requestId });
      return forbidden("You are no longer a member of this company.");
    }
    // Changes that aren't tools: task answers and event subscriptions.
    const caller = tenant;
    await requireWriteForMethods(request, grantedScopes(verified), (method) => auditCall(caller, method, "denied"));
    // One line per request saying which database it was routed to, so an
    // operator can check routing in the Worker's logs. Names only: the company
    // ID and the binding name, never a connection string or any business data.
    console.log(JSON.stringify({ step: "tenant routed", requestId: tenant.requestId, orgId: tenant.orgId, tier: tenant.tier, database: tenant.database }));
    // From here on nothing holds the user's token, so nothing can pass it on.
    const authInfo = toAuthInfo(verified, tenant, RESOURCE);
    const run = (r: Request) => handler.fetch(r, { authInfo });
    const clean = withoutCredentials(request);
    // ChatGPT needs a "more access" refusal in its own format (src/auth/chatgpt.ts).
    return isChatGpt(verified.azp) ? answerChatGpt(clean, run) : run(clean);
  },
  {
    // The one audience accepted: a token for any other server or address is a 401.
    resource: RESOURCE,
    // Everything on /mcp needs at least the read scope. Each tool then asks
    // for its own level (src/tools/scopes.ts).
    requiredScopes: [...LEVEL.read],
    // What a client that has no token is told to ask for first.
    challengeScopes: FIRST_SCOPES,
  },
);

// The default export must be an object with fetch, not the handler itself,
// because the Workers runtime treats a default-exported function as a WorkerEntrypoint.
export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    // Better Auth: sign-in, the OAuth endpoints (/api/auth/oauth2/...), the JWKS,
    // and the discovery documents MCP clients read before they sign anyone in:
    // /.well-known/oauth-protected-resource (which server signs users in for /mcp)
    // and /.well-known/oauth-authorization-server (where to authorize and get tokens).
    if (pathname.startsWith("/api/auth/") || pathname.startsWith("/.well-known/")) {
      return auth.handler(request);
    }

    // The sign-in, company and consent pages a person sees while connecting.
    const page = await authPage(request);
    if (page) return page;

    // The MCP endpoint needs a token, except for a CORS preflight (OPTIONS),
    // which carries no credentials and is answered by the handler.
    if (pathname === "/mcp" && request.method !== "OPTIONS") return mcp(request);

    return handler(request, env, ctx);
  },

  // The queue consumers (step 12). cloudflare.config.ts subscribes this
  // Worker to four queues (order imports and events, each with its
  // dead-letter queue), and Queues calls queue() with a batch from one of
  // them; batch.queue says which. Each handler acks or retries every message
  // itself (src/imports/consumer.ts), so this never throws for a message.
  async queue(batch) {
    // The names come from cloudflare.config.ts, which gives each Worker
    // (learn-mcp-step-17 here) its own queues, so steps never share one.
    if (batch.queue === env.ORDER_IMPORTS_DLQ) return handleDeadLetterBatch(batch);
    if (batch.queue === env.ORDER_IMPORTS_QUEUE) return handleImportBatch(batch);
    // Events (step 15): publishing the outbox and delivering to subscribers.
    if (batch.queue === env.EVENTS_DLQ) return handleDeadEventBatch(batch);
    if (batch.queue === env.EVENTS_QUEUE) return handleEventBatch(batch);
    // A queue this Worker doesn't know: leave the messages for Queues to
    // retry, and say so in the logs, rather than drop them unread.
    console.error(JSON.stringify({ step: "batch from an unknown queue", queue: batch.queue, messages: batch.messages.length }));
    batch.retryAll();
  },

  // Once an hour (the cron trigger in cloudflare.config.ts): sends any event
  // that was saved but whose message to the queue was lost.
  async scheduled() {
    const companies = await queueCatchUp();
    console.log(JSON.stringify({ step: "events catch-up queued", companies }));
  },
} satisfies ExportedHandler<Env>;
