import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callerFromAuthInfo, parseClaims, resolveCaller } from "../src/auth/caller";
import { rpc } from "./mcp";
import { ORIGIN, signUpAndConnect } from "./oauth";

function postMcp(headers: Record<string, string> = {}): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

describe("/mcp sign-in", () => {
  it("answers a request without a token with 401 and points to the discovery metadata", async () => {
    const response = await postMcp();
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource`);
    // The scopes a client should ask for.
    expect(challenge).toContain("offline_access");
  });

  it("refuses a token that isn't one of ours", async () => {
    const response = await postMcp({ Authorization: "Bearer not-a-real-token" });
    expect(response.status).toBe(401);
  });

  it("serves a request with a valid token", async () => {
    const { accessToken } = await signUpAndConnect();
    const reply = await rpc<{ tools: unknown[] }>("tools/list", {}, 1, accessToken);
    expect(reply.result?.tools.length).toBeGreaterThan(0);
  });

  it("refuses a valid token once the user has been removed from the company", async () => {
    const { accessToken, claims } = await signUpAndConnect();
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ?').bind(claims.sub).run();
    const response = await postMcp({ Authorization: `Bearer ${accessToken}` });
    expect(response.status).toBe(403);
  });
});

describe("the caller tools see", () => {
  it("comes from the token's user and company, with the role read from D1 each time", async () => {
    const { claims } = await signUpAndConnect();
    const verified = parseClaims(claims)!;
    expect(verified).not.toBeNull();

    const before = await resolveCaller(env.DB, verified);
    expect(before).toMatchObject({ userId: claims.sub, orgId: claims.org_id, role: "admin" });

    // Demote them: the very next request sees the new role, with the same token.
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", claims.sub).run();
    const after = await resolveCaller(env.DB, verified);
    expect(after?.role).toBe("member");
  });

  it("fails closed if a server is ever built without a verified caller", () => {
    expect(() => callerFromAuthInfo(undefined)).toThrow();
  });
});
