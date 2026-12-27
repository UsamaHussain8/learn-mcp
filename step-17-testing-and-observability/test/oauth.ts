import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { SCOPES } from "../src/auth/scopes";

// Runs the sign-in a client like Claude runs, so tests can call /mcp with a
// real access token. The client registers through Dynamic Client Registration,
// because a CIMD client would need a real URL to fetch.
export const ORIGIN = "https://example.com";
const REDIRECT = "https://client.example/callback";

function base64url(bytes: ArrayBuffer): string {
  return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Sign-in is limited per internet address (src/auth/options.ts). The tests sign
// up many people in seconds, so each request comes from an address of its own,
// in the header Cloudflare sets on real requests.
export const fromSomewhere = (): Record<string, string> => ({
  "CF-Connecting-IP": [100, ...crypto.getRandomValues(new Uint8Array(3))].join("."),
});

async function post(path: string, body: unknown, cookie = ""): Promise<Response> {
  return SELF.fetch(ORIGIN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie, ...fromSomewhere() },
    body: JSON.stringify(body),
  });
}

export type SignedIn = { accessToken: string; refreshToken?: string; claims: Record<string, unknown> };

// Signs up a new user (a fresh email each time), approves access and returns
// the tokens. Each new user gets a personal company where they are the admin.
export async function signUpAndConnect(name = "Test user", scope = SCOPES.join(" ")): Promise<SignedIn> {
  const email = `${crypto.randomUUID()}@example.com`;
  const registered = await post("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL(ORIGIN + "/api/auth/oauth2/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  }).toString();
  const toLogin = await SELF.fetch(authorize, { redirect: "manual", headers: fromSomewhere() });
  expect(toLogin.status).toBe(302);
  const loginUrl = new URL(toLogin.headers.get("Location")!, ORIGIN);
  expect(loginUrl.pathname).toBe("/sign-in");

  // What the sign-in page's script does: sign up, sending the signed query back.
  const signedUp = await post("/api/auth/sign-up/email", {
    name,
    email,
    password: "correct horse battery staple",
    oauth_query: loginUrl.search.slice(1),
  });
  expect(signedUp.status).toBe(200);
  const cookie = signedUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const consentUrl = new URL(((await signedUp.json()) as { url: string }).url, ORIGIN);
  // One company, so the picker is skipped and the user goes straight to consent.
  expect(consentUrl.pathname).toBe("/consent");

  const consented = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: consentUrl.search.slice(1) }, cookie);
  expect(consented.status).toBe(200);
  const callback = new URL(((await consented.json()) as { url: string }).url);
  expect(callback.origin + callback.pathname).toBe(REDIRECT);

  const token = await SELF.fetch(ORIGIN + "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...fromSomewhere() },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(token.status).toBe(200);
  const { access_token, refresh_token } = (await token.json()) as { access_token: string; refresh_token?: string };
  const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  return { accessToken: access_token, ...(refresh_token && { refreshToken: refresh_token }), claims };
}

// Signs an EXISTING user in through the same flow, and picks one of their
// companies on the company page, as someone in several companies does. Every
// test user's password is the one signUpAndConnect sets.
export async function connectToCompany(email: string, orgId: string, scope = SCOPES.join(" ")): Promise<SignedIn> {
  const registered = await post("/api/auth/oauth2/register", {
    client_name: "Test client",
    redirect_uris: [REDIRECT],
    token_endpoint_auth_method: "none",
  });
  expect(registered.status).toBe(201);
  const { client_id } = (await registered.json()) as { client_id: string };

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)).buffer);
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URL(ORIGIN + "/api/auth/oauth2/authorize");
  authorize.search = new URLSearchParams({
    response_type: "code",
    client_id,
    redirect_uri: REDIRECT,
    scope,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: `${ORIGIN}/mcp`,
  }).toString();
  const toLogin = await SELF.fetch(authorize, { redirect: "manual", headers: fromSomewhere() });
  const loginUrl = new URL(toLogin.headers.get("Location")!, ORIGIN);

  const signedIn = await post("/api/auth/sign-in/email", { email, password: "correct horse battery staple", oauth_query: loginUrl.search.slice(1) });
  expect(signedIn.status).toBe(200);
  const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  let next = new URL(((await signedIn.json()) as { url: string }).url, ORIGIN);

  if (next.pathname === "/select-company") {
    // What the company page's script does when a company is clicked.
    const active = await post("/api/auth/organization/set-active", { organizationId: orgId }, cookie);
    expect(active.status).toBe(200);
    const continued = await post("/api/auth/oauth2/continue", { postLogin: true, oauth_query: next.search.slice(1) }, cookie);
    expect(continued.status).toBe(200);
    next = new URL(((await continued.json()) as { url: string }).url, ORIGIN);
  }
  expect(next.pathname).toBe("/consent");

  const consented = await post("/api/auth/oauth2/consent", { accept: true, oauth_query: next.search.slice(1) }, cookie);
  expect(consented.status).toBe(200);
  const callback = new URL(((await consented.json()) as { url: string }).url);
  const token = await SELF.fetch(ORIGIN + "/api/auth/oauth2/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...fromSomewhere() },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: callback.searchParams.get("code")!,
      redirect_uri: REDIRECT,
      client_id,
      code_verifier: verifier,
      resource: `${ORIGIN}/mcp`,
    }),
  });
  expect(token.status).toBe(200);
  const { access_token, refresh_token } = (await token.json()) as { access_token: string; refresh_token?: string };
  const claims = JSON.parse(atob(access_token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  expect(claims.org_id).toBe(orgId);
  return { accessToken: access_token, ...(refresh_token && { refreshToken: refresh_token }), claims };
}
