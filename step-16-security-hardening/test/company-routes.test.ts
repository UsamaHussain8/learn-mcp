import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { ALLOWED_COMPANY_ROUTES, buildAuthOptions } from "../src/auth/options";
import { fromSomewhere, ORIGIN } from "./oauth";

// The sign-in library has web routes of its own for managing a company
// (SECURITY.md, risk 3). They skip our admin-only rule, the typed confirmation,
// the write limit and the audit log, so only the three our pages need answer.

type Browser = { cookie: string; userId: string; orgId: string; email: string };

/** Someone signed in with a browser: a session cookie, not an MCP token. */
async function browser(name: string): Promise<Browser> {
  const email = `${crypto.randomUUID()}@example.com`;
  const response = await call("POST", "/sign-up/email", { name, email, password: "correct horse battery staple" });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const userId = ((await response.json()) as { user: { id: string } }).user.id;
  const row = await env.DB.prepare('SELECT "organizationId" AS id FROM "member" WHERE "userId" = ?').bind(userId).first<{ id: string }>();
  return { cookie, userId, orgId: row!.id, email };
}

function call(method: "GET" | "POST", path: string, body?: unknown, cookie = ""): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/api/auth${path}`, {
    method,
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie, ...fromSomewhere() },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

const roles = async (orgId: string) =>
  (await env.DB.prepare('SELECT "userId", "role" FROM "member" WHERE "organizationId" = ? ORDER BY "userId"').bind(orgId).all()).results;

let admin: Browser;
let member: Browser; // an ordinary member of the admin's company, with it chosen as their company

beforeAll(async () => {
  admin = await browser("Routes admin");
  member = await browser("Routes member");
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), admin.orgId, member.userId, "member", new Date().toISOString())
    .run();
  const chosen = await call("POST", "/organization/set-active", { organizationId: admin.orgId }, member.cookie);
  expect(chosen.status).toBe(200);
  // Choosing a company names the company, never the people in it.
  expect(await chosen.text()).not.toContain(admin.email);
});

describe("the library's own company routes", () => {
  it.each(["/organization/list-members", "/organization/get-full-organization"])("%s doesn't show a member their colleagues", async (path) => {
    const response = await call("GET", `${path}?organizationId=${admin.orgId}`, undefined, member.cookie);
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(admin.email);
  });

  it("refuse even an admin, who has to use the tools", async () => {
    const before = await roles(admin.orgId);
    const memberId = (await env.DB.prepare('SELECT "id" FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(admin.orgId, member.userId).first<{ id: string }>())!.id;
    const invited = `${crypto.randomUUID()}@example.com`;
    for (const [path, body] of [
      ["/organization/invite-member", { email: invited, role: "admin", organizationId: admin.orgId }],
      ["/organization/update-member-role", { memberId, role: "admin", organizationId: admin.orgId }],
      ["/organization/remove-member", { memberIdOrEmail: member.email, organizationId: admin.orgId }],
      ["/organization/create", { name: "One more", slug: `more-${crypto.randomUUID()}` }],
      ["/organization/delete", { organizationId: admin.orgId }],
    ] as const) {
      expect((await call("POST", path, body, admin.cookie)).status, path).toBe(404);
    }
    expect(await roles(admin.orgId)).toEqual(before);
    expect(await env.DB.prepare('SELECT 1 FROM "invitation" WHERE "email" = ?').bind(invited).first()).toBeNull();
    expect((await env.DB.prepare('SELECT count(*) AS n FROM "member" WHERE "userId" = ?').bind(admin.userId).first<{ n: number }>())!.n).toBe(1);
  });

  it("can't be reached by writing the address another way", async () => {
    for (const path of ["/organization/list-members/", "//organization/list-members", "/organization/./list-members", "/organization/list%2Dmembers", "/Organization/List-Members"]) {
      const response = await call("GET", `${path}?organizationId=${admin.orgId}`, undefined, member.cookie);
      expect(response.status, path).not.toBe(200);
      expect(await response.text(), path).not.toContain(admin.email);
    }
  });

  it("are all closed but three, including any a library update adds", () => {
    const plugin = buildAuthOptions({ db: env.DB, secret: "x".repeat(32), baseURL: ORIGIN }).plugins.find((p) => p.id === "organization")!;
    const paths = Object.values(plugin.endpoints as Record<string, { path?: string }>).map((e) => e.path).filter((p): p is string => typeof p === "string");
    expect(paths.length).toBeGreaterThan(10);
    // The guard goes by this prefix, so a route outside it would slip past.
    expect(paths.filter((p) => !p.startsWith("/organization/"))).toEqual([]);
    expect(paths.filter((p) => ALLOWED_COMPANY_ROUTES.has(p)).sort()).toEqual(["/organization/accept-invitation", "/organization/list", "/organization/set-active"]);
  });

  it("still let a person see and choose their own companies", async () => {
    const response = await call("GET", "/organization/list", undefined, member.cookie);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { id: string }[]).map((c) => c.id).sort()).toEqual([admin.orgId, member.orgId].sort());
  });
});
