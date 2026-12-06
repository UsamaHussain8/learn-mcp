import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler, type StatelessMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { auth } from "./auth/auth";
import { callerFromAuthInfo, parseClaims, resolveCaller, toAuthInfo } from "./auth/caller";
import { SCOPES } from "./auth/options";
import { authPage } from "./auth/pages";
import { createServer } from "./server";

// Created once, when the Worker starts. It holds no request data: it only knows
// how to turn each request into a fresh server via the createServer factory.
// The factory gets the request's verified caller (see `mcp` below) and hands
// it to the server, so every tool knows who is calling. It also hands each
// server the handler's notify controls, which publish change events (such as
// "the resource list changed") to any subscriptions/listen stream open on this
// same handler, in this same Worker isolate.
const handler: StatelessMcpHandler = createMcpHandler(
  (ctx) => createServer(handler.notify, callerFromAuthInfo(ctx.authInfo)),
  { route: "/mcp" },
);

// JSON-RPC error for a valid token whose user has left the company.
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message } }, { status: 403 });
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
    const caller = await resolveCaller(env.DB, verified);
    if (!caller) return forbidden("You are no longer a member of this company.");
    const token = request.headers.get("Authorization")?.replace(/^\S+\s+/, "") ?? "";
    return handler.fetch(request, { authInfo: toAuthInfo(token, verified, caller) });
  },
  {
    resource: `${env.BETTER_AUTH_URL}/mcp`,
    // Tells a client that has no token which scopes to ask for.
    challengeScopes: SCOPES,
  },
);

// The default export must be an object with fetch, not the handler itself,
// because Wrangler treats a default-exported function as a WorkerEntrypoint.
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
} satisfies ExportedHandler<Env>;
