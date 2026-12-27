import { type McpServer, requireScopes, type ScopeChallengeHandler } from "@modelcontextprotocol/server";
import { auditCall, logToolCall } from "../audit/calls";
import { LEVEL, type Level, MISSING } from "../auth/scopes";
import { tenantFromAuthInfo } from "../tenant/tenant";

// registerAppTool (tools with a widget) passes scopeChallenge on to the SDK, but
// its own type doesn't list it yet.
declare module "@modelcontextprotocol/ext-apps/server" {
  interface ToolConfig {
    scopeChallenge?: ScopeChallengeHandler;
  }
}

// The per-tool scope check, for each tool's `scopeChallenge`. The MCP SDK runs
// it before the tool: with a scope missing, the tool never starts and the app
// gets HTTP 403 with WWW-Authenticate: Bearer error="insufficient_scope", which
// tells it to ask the person for more access.
//
// requireScopes compares names only: are all of these in the token's scope list?
// It knows nothing of companies or roles, it checks only tools that declare it
// (test/token-scopes.test.ts makes sure every tool does), and it lets a request
// with no verified token through, because requireMcpAuth has refused that
// already. So an admin tool still checks tenant.role, read from the database.
const levelOf = new Map<ScopeChallengeHandler, Level>();
function level(name: Level): ScopeChallengeHandler {
  const check = requireScopes(...LEVEL[name]);
  const handler: ScopeChallengeHandler = async (context) => {
    const challenge = await check(context);
    if (!challenge) return challenge;
    // The tool never runs, so this is the only place that can record it.
    // The name is a real tool's: the SDK found the tool to ask it this.
    const tenant = tenantFromAuthInfo(context.authInfo);
    const tool = String(context.request.params?.name);
    auditCall(tenant, tool, "denied");
    logToolCall(tenant, tool, "denied", "missing_scope", 0);
    return { ...challenge, errorDescription: MISSING[name] };
  };
  levelOf.set(handler, name);
  return handler;
}

export const needsRead = level("read");
export const needsWrite = level("write");
export const needsAdmin = level("admin");

// Lists each tool's scopes in its _meta.securitySchemes, taken from its
// scopeChallenge so the two can't disagree. ChatGPT needs the list before it
// offers to ask for more access; other apps ignore it. It protects nothing:
// the check above does. Call this before any tool is registered.
export function describeToolScopes(server: McpServer): void {
  const register = server.registerTool.bind(server) as (name: string, config: ToolConfig, run: unknown) => unknown;
  server.registerTool = ((name: string, config: ToolConfig, run: unknown) => {
    const needs = config.scopeChallenge && levelOf.get(config.scopeChallenge);
    if (!needs) return register(name, config, run);
    return register(name, { ...config, _meta: { ...config._meta, securitySchemes: [{ type: "oauth2", scopes: [...LEVEL[needs]] }] } }, run);
  }) as unknown as McpServer["registerTool"];
}
type ToolConfig = { scopeChallenge?: ScopeChallengeHandler; _meta?: Record<string, unknown> };
