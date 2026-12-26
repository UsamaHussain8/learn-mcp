import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { parseClaims, resolveTenant, tenantFromAuthInfo } from "../src/tenant/tenant";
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

describe("/mcp requests that shouldn't be served", () => {
  it("refuses a call from another website's page, even with a good token", async () => {
    const { accessToken } = await signUpAndConnect();
    for (const Origin of ["https://evil.example", "null", "https://localhost.evil.example"]) {
      expect((await postMcp({ Authorization: `Bearer ${accessToken}`, Origin })).status, Origin).toBe(403);
    }
    // No page behind it, as when Claude's or ChatGPT's servers call.
    expect((await postMcp({ Authorization: `Bearer ${accessToken}` })).status).toBe(200);
  });

  it.each([["everything", undefined], ["reading only", "openid stockroom:read"]])("refuses a very large request, for an app allowed %s", async (_name, scope) => {
    const { accessToken } = await signUpAndConnect("Large request", scope);
    const send = (body: BodyInit) =>
      SELF.fetch(`${ORIGIN}/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` }, body });
    const chunk = new TextEncoder().encode(" ".repeat(1024 * 1024));
    expect((await send(" ".repeat(5 * 1024 * 1024))).status).toBe(413);
    // Without a declared size, it must stop reading, not read to the end.
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent++ < 30) controller.enqueue(chunk.slice());
        else controller.close();
      },
    });
    expect((await send(endless)).status).toBe(413);
    expect(sent).toBeLessThan(15);
  });
});

describe("the tenant context tools see", () => {
  it("comes from the token's user and company, with the role read from D1 each time", async () => {
    const { claims } = await signUpAndConnect();
    const verified = parseClaims(claims)!;
    expect(verified).not.toBeNull();

    const before = await resolveTenant(env.DB, verified, "req-1");
    expect(before).toEqual({
      orgId: claims.org_id,
      userId: claims.sub,
      role: "admin",
      tier: "shared",
      database: "HYPERDRIVE",
      clientId: claims.azp,
      requestId: "req-1",
    });

    // Demote them: the very next request sees the new role, with the same token.
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", claims.sub).run();
    const after = await resolveTenant(env.DB, verified, "req-2");
    expect(after?.role).toBe("member");
  });

  it("fails closed if a server is ever built without a verified tenant", () => {
    expect(() => tenantFromAuthInfo(undefined)).toThrow();
  });
});
