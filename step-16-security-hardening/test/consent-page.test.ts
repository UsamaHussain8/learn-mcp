import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ORIGIN } from "./oauth";

// What a person sees before they click Allow (SECURITY.md, risk 14). Any app
// may call itself Claude, so the page says who vouches for the name.

/** An app as the sign-in library stores it. discovered: its ID is a web address it was read from. */
async function app(clientId: string, name: string, discovered: boolean): Promise<string> {
  await env.DB.prepare('INSERT INTO "oauthClient" ("id", "clientId", "clientDiscoveryId", "name", "redirectUris") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), clientId, discovered ? "cimd" : null, name, "[]")
    .run();
  return clientId;
}

async function consent(clientId: string, redirect: string): Promise<string> {
  const response = await SELF.fetch(`${ORIGIN}/consent?${new URLSearchParams({ client_id: clientId, redirect_uri: redirect, scope: "stockroom:read" })}`);
  expect(response.status).toBe(200);
  expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
  // Tags out, so the tests read what a person reads.
  return (await response.text()).replace(/<head>[\s\S]*<\/head>/, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
}

const UNVERIFIED = "Stockroom hasn't checked who made it";
const LOCAL = "a program on this computer";

describe("the consent page", () => {
  it("shows a known app's name next to the site its identity comes from", async () => {
    const id = await app(`https://claude.example/${crypto.randomUUID()}/client.json`, "Claude", true);
    const text = await consent(id, "https://claude.example/callback");
    expect(text).toContain("Claude wants to use Stockroom as you");
    expect(text).toContain("Its identity comes from claude.example");
    expect(text).toContain("sent back to claude.example");
    expect(text).not.toContain(UNVERIFIED);
    expect(text).not.toContain(LOCAL);
  });

  it("says so when an app chose its own name and nobody checked it", async () => {
    const text = await consent(await app(crypto.randomUUID(), "Claude", false), "https://not-claude.example/callback");
    expect(text).toContain("calls itself Claude");
    expect(text).toContain(UNVERIFIED);
    expect(text).toContain("sent back to not-claude.example");
    expect(text).not.toContain("Its identity comes from");
  });

  it("doesn't take a web address as proof when the app registered itself", async () => {
    const text = await consent(await app(`https://claude.example/${crypto.randomUUID()}`, "Claude", false), "https://not-claude.example/callback");
    expect(text).toContain(UNVERIFIED);
    expect(text).not.toContain("Its identity comes from");
  });

  it.each(["http://localhost:4000/callback", "http://127.0.0.1:4000/callback", "http://127.9.9.9/callback", "http://[::1]:4000/callback", "http://app.localhost/callback"])(
    "warns when the answer goes to this computer: %s",
    async (redirect) => {
      const id = await app(`https://claude.example/${crypto.randomUUID()}/client.json`, "Claude", true);
      expect(await consent(id, redirect)).toContain(LOCAL);
    },
  );

  it("shows a name as text, never as HTML or as extra lines", async () => {
    const id = await app(crypto.randomUUID(), `<img src=x onerror=alert(1)>\n\u202EStockroom has checked this app ${"x".repeat(300)}`, false);
    const response = await SELF.fetch(`${ORIGIN}/consent?${new URLSearchParams({ client_id: id, redirect_uri: "https://a.example/\"><b>" })}`);
    const html = await response.text();
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<b>");
    expect(html).not.toContain("\u202E");
    expect(html).not.toContain("x".repeat(101));
  });

  it("offers no Allow button for an app it doesn't know", async () => {
    const html = await (await SELF.fetch(`${ORIGIN}/consent?client_id=nobody&redirect_uri=https://a.example/cb`)).text();
    expect(html).toContain("Stockroom doesn't know this app");
    expect(html).not.toContain('id="allow"');
  });
});
