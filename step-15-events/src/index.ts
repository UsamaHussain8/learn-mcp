import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { SCOPES } from "./auth/options";
import { authPage } from "./auth/pages";
import { handleDeadEventBatch, handleEventBatch, queueCatchUp } from "./events/publish";
import { handleDeadLetterBatch, handleImportBatch } from "./imports/consumer";
import { createServer } from "./server";
import { parseClaims, resolveTenant, tenantFromAuthInfo, toAuthInfo } from "./tenant/tenant";
import { safeLogFields } from "./tools/errors";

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

// /mcp behind a valid token. requireMcpAuth checks the token's signature
// against our own keys, its issuer, its audience (it must have been minted for
// this /mcp URL, not another server) and its expiry. With no token, or a bad
// one, it answers 401 with a WWW-Authenticate header whose resource_metadata
// points to /.well-known/oauth-protected-resource, which is how Claude and
// ChatGPT find out where to sign the user in.
const mcp = requireMcpAuth(
  auth,
  async (request, claims) => {
    const verified = parseClaims(claims);
    // A token from our server without a company can't be used for tools.
    if (!verified) return forbidden("This token has no company. Disconnect and connect again.");
    // The one place a tenant context is made, once per request (src/tenant/tenant.ts).
    // Membership is checked here, so a removed member is refused before any tool runs.
    let tenant;
    try {
      tenant = await resolveTenant(env.DB, verified, crypto.randomUUID());
    } catch (err) {
      // The company's database route couldn't be read (the shared database
      // is unreachable, or its tenants row is broken). Fail closed: no tool
      // runs, and no other database is tried in its place.
      console.error(JSON.stringify({ orgId: verified.org_id, step: "tenant route lookup", ...safeLogFields(err) }));
      return unavailable("Your company's data can't be reached just now. Try again in a moment.");
    }
    if (!tenant) return forbidden("You are no longer a member of this company.");
    // One line per request saying which database it was routed to, so an
    // operator can check routing in the Worker's logs. Names only: the company
    // ID and the binding name, never a connection string or any business data.
    console.log(JSON.stringify({ step: "tenant routed", requestId: tenant.requestId, orgId: tenant.orgId, tier: tenant.tier, database: tenant.database }));
    const token = request.headers.get("Authorization")?.replace(/^\S+\s+/, "") ?? "";
    return handler.fetch(request, { authInfo: toAuthInfo(token, verified, tenant) });
  },
  {
    resource: `${env.BETTER_AUTH_URL}/mcp`,
    // Tells a client that has no token which scopes to ask for.
    challengeScopes: SCOPES,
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
    const page = authPage(request);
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
    // (learn-mcp-step-15 here) its own queues, so steps never share one.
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
