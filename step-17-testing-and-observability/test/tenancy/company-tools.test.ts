import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { withTenant } from "../../src/db/tenant";
import { userStateFor } from "../../src/state/user-state-stub";
import { subscribe } from "../events/helpers";
import { callConfirmed, callTool, rpc } from "../mcp";
import { fromSomewhere, connectToCompany, ORIGIN, type SignedIn, signUpAndConnect } from "../oauth";

// The company tools: list_my_companies, get/update_company_settings,
// invite_member and remove_member. Membership decides which company a call
// acts for; the role decides whether it may change anything there.

async function demote(user: SignedIn): Promise<void> {
  await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?')
    .bind("member", user.claims.sub, user.claims.org_id)
    .run();
}

async function emailOf(user: SignedIn): Promise<string> {
  const row = await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(user.claims.sub).first<{ email: string }>();
  return row!.email;
}

// A browser sign-up outside any OAuth flow, as someone opening an invitation
// link would do. Returns the session cookie.
async function browserSignUp(email: string): Promise<{ cookie: string; userId: string }> {
  const response = await SELF.fetch(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, ...fromSomewhere() },
    body: JSON.stringify({ name: "Invitee", email, password: "correct horse battery staple" }),
  });
  expect(response.status).toBe(200);
  const cookie = response.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  const { user } = (await response.json()) as { user: { id: string } };
  return { cookie, userId: user.id };
}

async function verifyEmail(userId: string): Promise<void> {
  await env.DB.prepare('UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?').bind(userId).run();
}

function accept(cookie: string, invitationId: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/api/auth/organization/accept-invitation`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
    body: JSON.stringify({ invitationId }),
  });
}

async function isMemberOf(userId: string, orgId: unknown): Promise<boolean> {
  const row = await env.DB.prepare('SELECT 1 AS ok FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).first();
  return row !== null;
}

function invitationIdFrom(result: { structuredContent?: Record<string, unknown> }): string {
  return new URL(result.structuredContent!.accept_url as string).searchParams.get("id")!;
}

describe("list_my_companies", () => {
  it("lists the user's companies, marks this connection's one, and says how to switch", async () => {
    const user = await signUpAndConnect("Two companies");
    const other = await signUpAndConnect("Other company");
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), other.claims.org_id, user.claims.sub, "member", new Date().toISOString())
      .run();

    const reply = await callTool("list_my_companies", {}, 1, user.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const out = reply.result.structuredContent as { companies: { role: string; current: boolean }[]; how_to_switch: string };
    expect(out.companies).toHaveLength(2);
    expect(out.companies.filter((c) => c.current)).toHaveLength(1);
    expect(out.companies.find((c) => c.current)?.role).toBe("admin");
    expect(out.how_to_switch).toMatch(/connect again/);
    // Company IDs aren't shown: nothing can be done with them.
    expect(JSON.stringify(out)).not.toContain(other.claims.org_id as string);
  });

  it("takes no input, so it can't switch company", async () => {
    const user = await signUpAndConnect("No switching");
    const reply = await rpc<{ tools: { name: string; inputSchema: { properties?: Record<string, unknown> } }[] }>("tools/list", {}, 1, user.accessToken);
    const tool = reply.result!.tools.find((t) => t.name === "list_my_companies")!;
    expect(Object.keys(tool.inputSchema.properties ?? {})).toEqual([]);
  });
});

describe("company settings", () => {
  it("start at the defaults, and an admin's change is saved and read back", async () => {
    const admin = await signUpAndConnect("Settings admin");
    const before = await callTool("get_company_settings", {}, 1, admin.accessToken);
    expect(before.result.structuredContent).toEqual({ currency: "PKR", fiscal_year_start_month: 7, large_order_from: null, monthly_sales_target: null });

    const saved = await callConfirmed("update_company_settings", { currency: "USD", large_order_from: 2500.5 }, 2, admin.accessToken);
    expect(saved.result.isError).toBeFalsy();
    expect(saved.result.structuredContent).toEqual({ currency: "USD", fiscal_year_start_month: 7, large_order_from: 2500.5 });

    const after = await callTool("get_company_settings", {}, 3, admin.accessToken);
    expect(after.result.structuredContent).toEqual({ currency: "USD", fiscal_year_start_month: 7, large_order_from: 2500.5, monthly_sales_target: null });
  });

  it("show the monthly sales target straight after it changes, even with the settings cached", async () => {
    const admin = await signUpAndConnect("Target admin");
    const other = await signUpAndConnect("Target outsider");
    await callTool("get_company_settings", {}, 1, admin.accessToken); // fills the cache
    const saved = await callConfirmed("update_company_playbook", { monthly_sales_target: 2_500_000 }, 2, admin.accessToken);
    expect(saved.result.isError).toBeFalsy();

    const read = await callTool("get_company_settings", {}, 3, admin.accessToken);
    expect(read.result.structuredContent).toMatchObject({ monthly_sales_target: 2_500_000 });
    expect(read.result.content[0]!.text).toContain("Monthly sales target: PKR 2500000.");
    const theirs = await callTool("get_company_settings", {}, 4, other.accessToken);
    expect(theirs.result.structuredContent).toMatchObject({ monthly_sales_target: null });
  });

  it("no longer accept the old name, sales_threshold", async () => {
    const admin = await signUpAndConnect("Old name");
    const reply = await callTool("update_company_settings", { sales_threshold: 5 }, 1, admin.accessToken);
    expect(reply.result?.isError ?? true).toBe(true);
  });

  it("don't change until the change is confirmed", async () => {
    const admin = await signUpAndConnect("Settings preview admin");
    const preview = await callTool("update_company_settings", { currency: "USD" }, 1, admin.accessToken);
    expect(preview.result.structuredContent).toHaveProperty("confirmation");
    const read = await callTool("get_company_settings", {}, 2, admin.accessToken);
    expect(read.result.structuredContent).toMatchObject({ currency: "PKR" });
  });

  it("are cached in KV under the company's key, and the cache is cleared on update", async () => {
    const admin = await signUpAndConnect("Cache admin");
    const key = `org:${admin.claims.org_id}:settings`;
    expect(await env.TENANT_CACHE.get(key)).toBeNull();

    await callTool("get_company_settings", {}, 1, admin.accessToken);
    expect(await env.TENANT_CACHE.get(key, "json")).toEqual({ currency: "PKR", fiscal_year_start_month: 7, large_order_from: null });

    await callConfirmed("update_company_settings", { fiscal_year_start_month: 1 }, 2, admin.accessToken);
    expect(await env.TENANT_CACHE.get(key)).toBeNull();

    const reread = await callTool("get_company_settings", {}, 3, admin.accessToken);
    expect(reread.result.structuredContent).toMatchObject({ fiscal_year_start_month: 1 });
  });

  it("ignores a cached value that doesn't match the schema", async () => {
    const admin = await signUpAndConnect("Bad cache");
    await env.TENANT_CACHE.put(`org:${admin.claims.org_id}:settings`, JSON.stringify({ currency: "XXX" }));
    const reply = await callTool("get_company_settings", {}, 1, admin.accessToken);
    expect(reply.result.structuredContent).toMatchObject({ currency: "PKR" });
  });

  it("can't be changed by a member, who gets a 403 and changes nothing", async () => {
    const user = await signUpAndConnect("Settings member");
    await demote(user);
    const reply = await callConfirmed("update_company_settings", { currency: "EUR" }, 1, user.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^403 Forbidden/);
    // Members can still read them.
    const read = await callTool("get_company_settings", {}, 2, user.accessToken);
    expect(read.result.structuredContent).toMatchObject({ currency: "PKR" });
  });

  it("refuse values outside the rules", async () => {
    const admin = await signUpAndConnect("Bad values");
    for (const args of [{}, { currency: "XYZ" }, { fiscal_year_start_month: 13 }, { large_order_from: -1 }]) {
      const reply = await callConfirmed("update_company_settings", args, 1, admin.accessToken);
      expect(reply.result.isError, JSON.stringify(args)).toBe(true);
    }
  });

  it("are kept apart by row-level security: one company never reads another's", async () => {
    const a = await signUpAndConnect("Settings A");
    const b = await signUpAndConnect("Settings B");
    await callConfirmed("update_company_settings", { currency: "GBP" }, 1, b.accessToken);
    const aView = await callTool("get_company_settings", {}, 2, a.accessToken);
    expect(aView.result.structuredContent).toMatchObject({ currency: "PKR" });
    // The connector acting for A sees no row of B's, even without a WHERE.
    const rows = await withTenant(env.HYPERDRIVE.connectionString, { orgId: a.claims.org_id as string }, async (db) => (await db.query("SELECT org_id FROM company_settings")).rows);
    expect(rows).toEqual([]);
  });
});

describe("invite_member", () => {
  it("lets an admin invite someone, who joins after signing in with that verified email", async () => {
    const admin = await signUpAndConnect("Inviting admin");
    const email = `${crypto.randomUUID()}@example.com`;
    const reply = await callConfirmed("invite_member", { email }, 1, admin.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(reply.result.structuredContent).toMatchObject({ status: "invited", email, role: "member" });
    expect(reply.result.structuredContent!.accept_url).toMatch(/^https:\/\/example\.com\/accept-invitation\?id=/);
    const invitationId = invitationIdFrom(reply.result);

    const invitee = await browserSignUp(email);
    await verifyEmail(invitee.userId);
    const accepted = await accept(invitee.cookie, invitationId);
    expect(accepted.status).toBe(200);
    expect(await isMemberOf(invitee.userId, admin.claims.org_id)).toBe(true);
  });

  it("renews an open invitation instead of making a second one", async () => {
    const admin = await signUpAndConnect("Re-inviting admin");
    const email = `${crypto.randomUUID()}@example.com`;
    const first = await callConfirmed("invite_member", { email }, 1, admin.accessToken);
    const second = await callConfirmed("invite_member", { email, role: "admin" }, 2, admin.accessToken);
    expect(second.result.structuredContent).toMatchObject({ status: "already_invited", role: "admin" });
    expect(invitationIdFrom(second.result)).toBe(invitationIdFrom(first.result));
  });

  it("can't be accepted with an unverified email", async () => {
    const admin = await signUpAndConnect("Admin, unverified invitee");
    const email = `${crypto.randomUUID()}@example.com`;
    const invitationId = invitationIdFrom((await callConfirmed("invite_member", { email }, 1, admin.accessToken)).result);
    const invitee = await browserSignUp(email);
    const response = await accept(invitee.cookie, invitationId);
    expect(response.status).toBe(403);
    expect(await isMemberOf(invitee.userId, admin.claims.org_id)).toBe(false);
  });

  it("can't be accepted by someone signed in with another email, even a verified one", async () => {
    const admin = await signUpAndConnect("Admin, wrong invitee");
    const invitationId = invitationIdFrom((await callConfirmed("invite_member", { email: `${crypto.randomUUID()}@example.com` }, 1, admin.accessToken)).result);
    const stranger = await browserSignUp(`${crypto.randomUUID()}@example.com`);
    await verifyEmail(stranger.userId);
    const response = await accept(stranger.cookie, invitationId);
    expect(response.status).toBe(403);
    expect(await isMemberOf(stranger.userId, admin.claims.org_id)).toBe(false);
  });

  it("refuses to invite someone who is already a member", async () => {
    const admin = await signUpAndConnect("Admin inviting self");
    const reply = await callConfirmed("invite_member", { email: await emailOf(admin) }, 1, admin.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/already a member/);
  });

  it("gives a member a 403 and creates no invitation", async () => {
    const user = await signUpAndConnect("Member inviting");
    await demote(user);
    const email = `${crypto.randomUUID()}@example.com`;
    const reply = await callConfirmed("invite_member", { email }, 1, user.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^403 Forbidden/);
    const row = await env.DB.prepare('SELECT 1 FROM "invitation" WHERE "email" = ?').bind(email).first();
    expect(row).toBeNull();
  });

  it("serves the accept page with the same strict security headers as the sign-in pages", async () => {
    const response = await SELF.fetch(`${ORIGIN}/accept-invitation?id=abc`);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");
    expect(await response.text()).toContain('data-page="accept-invitation"');
  });
});

describe("remove_member", () => {
  // An admin's company with a second person in it, as a member, connected to
  // that company (their token speaks for it, not for their own company).
  async function companyWithTwo(): Promise<{ admin: SignedIn; member: SignedIn; memberEmail: string }> {
    const admin = await signUpAndConnect("Removing admin");
    const other = await signUpAndConnect("To be removed");
    const memberEmail = await emailOf(other);
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), admin.claims.org_id, other.claims.sub, "member", new Date().toISOString())
      .run();
    const member = await connectToCompany(memberEmail, admin.claims.org_id as string);
    return { admin, member, memberEmail };
  }

  it("previews first, removes only when confirmed, and the removed member is refused on their next call", async () => {
    const { admin, member, memberEmail } = await companyWithTwo();

    const preview = await callTool("remove_member", { email: memberEmail }, 1, admin.accessToken);
    expect(preview.result.structuredContent).toMatchObject({ status: "preview", member: { email: memberEmail } });
    expect(await isMemberOf(member.claims.sub as string, admin.claims.org_id)).toBe(true);

    const removed = await callConfirmed("remove_member", { email: memberEmail }, 2, admin.accessToken);
    expect(removed.result.isError).toBeFalsy();
    expect(removed.result.structuredContent).toMatchObject({ status: "removed" });
    expect(await isMemberOf(member.claims.sub as string, admin.claims.org_id)).toBe(false);

    // Their token for that company now gets nothing.
    const after = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${member.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "describe_schema", arguments: {} } }),
    });
    expect(after.status).toBe(403);
  });

  it("clears their draft and event subscriptions, so nothing comes back if they are invited again", async () => {
    const { admin, member, memberEmail } = await companyWithTwo();
    const orgId = admin.claims.org_id as string;
    const userId = member.claims.sub as string;
    const state = userStateFor({ orgId, userId });
    await state.addToDraft({ customer: { lookup: "someone@example.com", name: "Someone" }, lines: [] });
    await subscribe({ orgId, userId }, "https://hooks.example.com/left-behind");
    expect(await state.listSubscriptions()).toHaveLength(1);
    expect((await state.viewDraft()).customer).toBe("Someone");

    await callConfirmed("remove_member", { email: memberEmail }, 1, admin.accessToken);
    expect(await state.listSubscriptions()).toEqual([]);
    expect((await state.viewDraft()).customer).toBeNull();
  });

  it("revokes the removed member's refresh tokens for that company", async () => {
    const { admin, member, memberEmail } = await companyWithTwo();
    const before = await env.DB.prepare('SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL')
      .bind(member.claims.sub, admin.claims.org_id)
      .first<{ n: number }>();
    expect(before!.n).toBeGreaterThan(0);
    await callConfirmed("remove_member", { email: memberEmail }, 1, admin.accessToken);
    const open = await env.DB.prepare('SELECT count(*) AS n FROM "oauthRefreshToken" WHERE "userId" = ? AND "referenceId" = ? AND "revoked" IS NULL')
      .bind(member.claims.sub, admin.claims.org_id)
      .first<{ n: number }>();
    expect(open!.n).toBe(0);
  });

  it("won't remove the caller themselves", async () => {
    const admin = await signUpAndConnect("Self-removing admin");
    const reply = await callConfirmed("remove_member", { email: await emailOf(admin) }, 1, admin.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(await isMemberOf(admin.claims.sub as string, admin.claims.org_id)).toBe(true);
  });

  it("can't reach anyone in another company, and says so in the same words as for nobody", async () => {
    const admin = await signUpAndConnect("Admin A");
    const outsider = await signUpAndConnect("Someone in B");
    const theirs = await callConfirmed("remove_member", { email: await emailOf(outsider) }, 1, admin.accessToken);
    const nobody = await callConfirmed("remove_member", { email: `${crypto.randomUUID()}@example.com` }, 2, admin.accessToken);
    expect(theirs.result.isError).toBe(true);
    expect(theirs.result.content[0]!.text).toBe(nobody.result.content[0]!.text);
    expect(await isMemberOf(outsider.claims.sub as string, outsider.claims.org_id)).toBe(true);
  });

  it("gives a member a 403 and removes nobody", async () => {
    const { admin, member } = await companyWithTwo();
    const reply = await callConfirmed("remove_member", { email: await emailOf(admin) }, 1, member.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/^403 Forbidden/);
    expect(await isMemberOf(admin.claims.sub as string, admin.claims.org_id)).toBe(true);
  });

  it("is marked destructive, and the other company tools are marked as they behave", async () => {
    const user = await signUpAndConnect("Annotations");
    const reply = await rpc<{ tools: { name: string; annotations: Record<string, boolean> }[] }>("tools/list", {}, 1, user.accessToken);
    const hints = Object.fromEntries(reply.result!.tools.map((t) => [t.name, t.annotations]));
    expect(hints.remove_member).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(hints.invite_member).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(hints.update_company_settings).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: true });
    expect(hints.get_company_settings).toMatchObject({ readOnlyHint: true });
    expect(hints.list_my_companies).toMatchObject({ readOnlyHint: true });
  });
});
