import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { fromSomewhere } from "./oauth";

const ORIGIN = "https://example.com";

async function json(path: string): Promise<Record<string, unknown>> {
  const response = await SELF.fetch(ORIGIN + path);
  expect(response.status).toBe(200);
  return response.json();
}

async function signUp(email: string, name: string): Promise<Response> {
  return SELF.fetch(ORIGIN + "/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...fromSomewhere() },
    body: JSON.stringify({ email, name, password: "correct horse battery staple" }),
  });
}

describe("OAuth discovery", () => {
  it("publishes protected-resource metadata that points at our auth server", async () => {
    const metadata = await json("/.well-known/oauth-protected-resource");
    expect(metadata.resource).toBe(`${ORIGIN}/mcp`);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata that offers CIMD, public clients and PKCE", async () => {
    const metadata = await json("/.well-known/oauth-authorization-server/api/auth");
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    // Claude uses a Client ID Metadata Document only when both of these are present.
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    expect(metadata.code_challenge_methods_supported).toEqual(["S256"]);
    // Dynamic Client Registration stays available as the fallback.
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
  });
});

describe("companies", () => {
  it("gives a new user a personal company where they are the admin", async () => {
    const response = await signUp("ayesha@example.com", "Ayesha");
    expect(response.status).toBe(200);
    const { user } = (await response.json()) as { user: { id: string } };

    const { results } = await env.DB.prepare('SELECT "role" FROM "member" WHERE "userId" = ?')
      .bind(user.id)
      .all<{ role: string }>();
    expect(results).toEqual([{ role: "admin" }]);

    // The new session starts in that company.
    const session = await env.DB.prepare('SELECT "activeOrganizationId" FROM "session" WHERE "userId" = ?')
      .bind(user.id)
      .first<{ activeOrganizationId: string | null }>();
    expect(session?.activeOrganizationId).toBeTruthy();
  });
});

describe("sign-in pages", () => {
  it.each(["/sign-in", "/select-company", "/consent"])("serves %s with a strict CSP", async (path) => {
    const response = await SELF.fetch(ORIGIN + path);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("text/html");
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  });
});

describe("an expired sign-in link", () => {
  it("is refused with invalid_signature, which the page explains as expired", async () => {
    const response = await SELF.fetch(ORIGIN + "/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: ORIGIN, ...fromSomewhere() },
      body: JSON.stringify({ email: "x@example.com", password: "whatever-password", oauth_query: "client_id=abc&exp=1&sig=bad" }),
    });
    expect(response.status).toBe(400);
    const body = await response.json();
    expect(body).toEqual({ error: "invalid_signature" });

    const script = await (await SELF.fetch(ORIGIN + "/auth/pages.js")).text();
    expect(script).toContain("This sign-in link has expired");
    // A failed fetch shows a clear message, never the browser's bare "Failed to fetch".
    expect(script).toContain("Couldn't reach Stockroom");
  });
});
