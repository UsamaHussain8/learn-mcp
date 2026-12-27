import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { DatabaseBinding, Route, Tier } from "../db/router";
import { routeFromSharedDatabase } from "./tier";

// The tenant context: which company a request acts for, who is acting, and
// what they may do there. It is resolved ONCE per request, here, in
// resolveTenant, and handed to every tool, resource and prompt by
// createServer (src/server.ts). Nothing else creates one (book lessons 18.9
// and 18.10).
//
// - orgId: the company. It comes only from the verified access token's org_id
//   claim, which the user picked while connecting. A token speaks for that one
//   company for its whole life: to work in another company, the user
//   reconnects and gets a new token. No tool argument can change it.
// - userId: the signed-in user (the token's subject).
// - role: their role in that company RIGHT NOW, read from the membership table
//   on this request, never taken from the token.
// - tier: where the company's data lives: "shared" tables with row-level
//   security, or a "dedicated" database of its own (see TENANCY.md), read
//   from the tenants table.
// - database: the Hyperdrive binding of that database. Only the router in
//   forTenant (src/db/for-tenant.ts) uses it: tools never look at the tier or
//   the database, they just call forTenant.
// - clientId: the app holding the token, such as Claude or ChatGPT, for logs.
// - requestId: one ID per request, carried into background work and logs.
//
// Membership decides WHICH company's data a call may touch: someone who is no
// longer a member gets no tenant context at all, so no tool runs. The role
// decides WHAT the call may do there: admin-only tools check tenant.role.
export type Role = "admin" | "member";
export type { DatabaseBinding, Tier };

export type Tenant = Readonly<{
  orgId: string;
  userId: string;
  role: Role;
  tier: Tier;
  database: DatabaseBinding;
  clientId: string;
  requestId: string;
}>;

// The claims /mcp needs from a verified access token. requireMcpAuth has
// already checked the signature, issuer, audience and expiry; this checks that
// the token also carries what our tools rely on.
const TokenClaims = z.object({
  sub: z.string().min(1),
  org_id: z.string().min(1),
  azp: z.string().min(1),
  scope: z.string().default(""),
  // Required: requireMcpAuth refuses a token past its expiry, but would let
  // through one that names no expiry at all. We never issue one like that.
  exp: z.number(),
});

export type VerifiedClaims = z.infer<typeof TokenClaims>;

export function parseClaims(claims: unknown): VerifiedClaims | null {
  const parsed = TokenClaims.safeParse(claims);
  return parsed.success ? parsed.data : null;
}

// Better Auth stores a member's roles as a comma-separated list. Anyone who is
// an admin (or owner, Better Auth's default creator role) counts as admin.
function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The user's role in the company right now, or null if they are no longer a
// member. resolveTenant uses it for every request, and background work (the
// step 12 queue consumer) uses it right before each consequential action, so
// a person removed or demoted after the work was queued loses the right then.
export async function currentRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

// Looks the membership up in D1 on every request, so a member who is removed,
// or an admin who is demoted, loses that access on their very next call
// instead of when their token expires. Returns null if the user is no longer a
// member of the token's company: the request is then refused before any tool runs.
// Membership is checked first, so the database route is only looked up for a member.
// lookupRoute is a parameter only so tests can give a fixed route.
export async function resolveTenant(
  db: D1Database,
  claims: VerifiedClaims,
  requestId: string,
  lookupRoute: (orgId: string) => Promise<Route> = routeFromSharedDatabase,
): Promise<Tenant | null> {
  const role = await currentRole(db, claims.sub, claims.org_id);
  if (!role) return null;
  const route = await lookupRoute(claims.org_id);
  return Object.freeze({
    orgId: claims.org_id,
    userId: claims.sub,
    role,
    tier: route.tier,
    database: route.database,
    clientId: claims.azp,
    requestId,
  });
}

// The MCP SDK carries per-request identity as AuthInfo and hands it to our
// server factory. We put the resolved tenant in its `extra` field.
//
// The user's token is NOT in it (step 16). The SDK's type wants a string, so it
// gets a note instead: no tool can pass the token on to another service,
// because no tool ever has it.
export function toAuthInfo(claims: VerifiedClaims, tenant: Tenant, resource: string): AuthInfo {
  return {
    token: "withheld: see toAuthInfo",
    clientId: tenant.clientId,
    // What requireScopes compares each tool's needs with (src/tools/scopes.ts).
    scopes: grantedScopes(claims),
    expiresAt: claims.exp,
    // This server's own /mcp address: a 403 for a missing scope points there.
    resource: new URL(resource),
    extra: { tenant },
  };
}

export function grantedScopes(claims: VerifiedClaims): string[] {
  return claims.scope.split(" ").filter(Boolean);
}

// The request as the MCP handler gets it: checked already, so without the
// headers that prove who the caller is. The other way a tool could reach them.
export function withoutCredentials(request: Request): Request {
  const copy = new Request(request);
  for (const name of ["Authorization", "DPoP", "Cookie"]) copy.headers.delete(name);
  return copy;
}

export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): Tenant {
  const tenant = authInfo?.extra?.tenant as Tenant | undefined;
  // Only reachable if /mcp were served without requireMcpAuth: fail closed.
  if (!tenant) throw new Error("No verified tenant on this request");
  return tenant;
}
