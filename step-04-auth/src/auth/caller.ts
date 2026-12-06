import type { AuthInfo } from "@modelcontextprotocol/server";
import { z } from "zod";

// Who is calling /mcp, as every tool, resource and prompt sees it.
// - userId: the signed-in user (the token's subject).
// - orgId: the company they chose when they connected (from the verified token).
// - role: their role in that company right now, read from D1 on this request.
// - clientId: the app that holds the token, such as Claude or ChatGPT.
// None of these ever comes from a tool argument.
export type Role = "admin" | "member";
export type Caller = { userId: string; orgId: string; role: Role; clientId: string };

// The claims /mcp needs from a verified access token. requireMcpAuth has
// already checked the signature, issuer, audience and expiry; this checks that
// the token also carries what our tools rely on.
const TokenClaims = z.object({
  sub: z.string().min(1),
  org_id: z.string().min(1),
  azp: z.string().min(1),
  scope: z.string().optional(),
  exp: z.number().optional(),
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

// Looks the caller's membership up in D1 on every request, so a user removed
// from the company, or demoted, loses that access on their very next call
// instead of when their token expires. Returns null if they are no longer a member.
export async function resolveCaller(db: D1Database, claims: VerifiedClaims): Promise<Caller | null> {
  const row = await db
    .prepare('SELECT "role" FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
    .bind(claims.sub, claims.org_id)
    .first<{ role: string }>();
  if (!row) return null;
  return { userId: claims.sub, orgId: claims.org_id, role: toRole(row.role), clientId: claims.azp };
}

// The MCP SDK carries per-request identity as AuthInfo and hands it to our
// server factory. We put the resolved caller in its `extra` field.
export function toAuthInfo(token: string, claims: VerifiedClaims, caller: Caller): AuthInfo {
  return {
    token,
    clientId: caller.clientId,
    scopes: claims.scope ? claims.scope.split(" ") : [],
    ...(claims.exp !== undefined && { expiresAt: claims.exp }),
    extra: { caller },
  };
}

export function callerFromAuthInfo(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  // Only reachable if /mcp were served without requireMcpAuth: fail closed.
  if (!caller) throw new Error("No verified caller on this request");
  return caller;
}
