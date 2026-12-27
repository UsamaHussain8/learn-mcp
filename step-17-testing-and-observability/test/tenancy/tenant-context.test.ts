import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withTenant } from "../../src/db/tenant";
import { callConfirmed, callTool, rpc } from "../mcp";
import { ORIGIN, signUpAndConnect } from "../oauth";
import { mentionsB, type TwoCompanies, twoCompanies } from "../two-companies";

// The tenant context's negative tests. The company comes only from the
// verified token, membership is re-checked on every request, and the role is
// read fresh each time: membership decides which company's data a call may
// touch, and the role decides what it may do there.

function postMcp(accessToken: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "describe_schema", arguments: {} } }),
  });
}

async function setRole(userId: unknown, orgId: unknown, role: string): Promise<void> {
  await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind(role, userId, orgId).run();
}

let co: TwoCompanies;
beforeAll(async () => {
  co = await twoCompanies();
});

describe("a removed member", () => {
  it("is refused on the very next call with the same, still-valid token", async () => {
    const user = await signUpAndConnect("Soon removed");
    expect((await postMcp(user.accessToken)).status).toBe(200);

    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(user.claims.sub, user.claims.org_id)
      .run();

    const after = await postMcp(user.accessToken);
    expect(after.status).toBe(403);
    // No tool ran: the answer is a protocol error, not a tool result.
    const body = (await after.json()) as { error?: { message: string }; result?: unknown };
    expect(body.result).toBeUndefined();
    expect(body.error?.message).toMatch(/no longer a member/);
  });

  it("is still refused for the old company after joining another one", async () => {
    // Removed from company A, then added to company B: the token was issued
    // for A and speaks for A only, so it must not quietly start acting for B.
    const user = await signUpAndConnect("Moved");
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?')
      .bind(user.claims.sub, user.claims.org_id)
      .run();
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), co.bOrg, user.claims.sub, "admin", new Date().toISOString())
      .run();
    expect((await postMcp(user.accessToken)).status).toBe(403);
  });
});

describe("a demoted admin", () => {
  it("loses an admin-only tool on the next call, and keeps the member tools", async () => {
    const admin = await signUpAndConnect("Demoted admin");
    const before = await callTool("list_company_members", {}, 1, admin.accessToken);
    expect(before.result.isError).toBeFalsy();

    await setRole(admin.claims.sub, admin.claims.org_id, "member");

    const after = await callTool("list_company_members", {}, 2, admin.accessToken);
    expect(after.result.isError).toBe(true);
    expect(after.result.content[0]!.text).toMatch(/^403 Forbidden/);
    expect(after.result.structuredContent).toBeUndefined();

    // Still a member: the company's data is still theirs to read.
    const read = await callTool("describe_schema", {}, 3, admin.accessToken);
    expect(read.result.isError).toBeFalsy();
  });

  it("gets admin back on the next call when promoted again", async () => {
    const user = await signUpAndConnect("Promoted again");
    await setRole(user.claims.sub, user.claims.org_id, "member");
    expect((await callTool("list_company_members", {}, 1, user.accessToken)).result.isError).toBe(true);
    await setRole(user.claims.sub, user.claims.org_id, "admin");
    expect((await callTool("list_company_members", {}, 2, user.accessToken)).result.isError).toBeFalsy();
  });
});

describe("a token speaks for one company", () => {
  it("keeps acting for the company it was issued for, even when the user also joins another", async () => {
    // Company A's user joins company B as an admin. Their existing token was
    // issued for A, so it still reads A's data and never B's.
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), co.bOrg, co.a.claims.sub, "admin", new Date().toISOString())
      .run();
    try {
      const reply = await callTool("list_orders", { limit: 50 }, 1, co.a.accessToken);
      expect(reply.result.isError).toBeFalsy();
      expect(mentionsB(reply.result)).toBe(false);
      const members = await callTool("list_company_members", {}, 2, co.a.accessToken);
      const ids = (members.result.structuredContent?.members as { userId: string }[]).map((m) => m.userId);
      expect(ids).toEqual([co.a.claims.sub]);
    } finally {
      await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(co.a.claims.sub, co.bOrg).run();
    }
  });
});

// Every way a tool argument might try to name a company or a user.
const IDENTITY_ARGS = (bOrg: string, bUser: string) => ({
  org_id: bOrg,
  orgId: bOrg,
  organizationId: bOrg,
  company_id: bOrg,
  companyId: bOrg,
  tenant_id: bOrg,
  tenantId: bOrg,
  user_id: bUser,
  userId: bUser,
});

/** Every field name in a JSON Schema, however deep: inside objects, lists, choices and shared definitions. */
function fieldNames(schema: unknown): string[] {
  if (Array.isArray(schema)) return schema.flatMap(fieldNames);
  if (typeof schema !== "object" || schema === null) return [];
  return Object.entries(schema).flatMap(([key, value]) =>
    key === "properties" ? [...Object.keys(value as object), ...Object.values(value as object).flatMap(fieldNames)] : fieldNames(value),
  );
}

describe("no tool takes a company or user as input", () => {
  it("would notice a company or user field deep inside a schema", () => {
    const deep = { properties: { lines: { type: "array", items: { anyOf: [{ type: "null" }, { properties: { userId: { type: "string" } } }] } } } };
    expect(fieldNames(deep)).toEqual(["lines", "userId"]);
  });

  it("declares no company, organization, tenant or user field in any tool's input schema", async () => {
    const reply = await rpc<{ tools: { name: string; inputSchema: unknown }[] }>("tools/list", {}, 1, co.a.accessToken);
    const tools = reply.result!.tools;
    expect(tools.length).toBeGreaterThan(0);
    for (const tool of tools) {
      const fields = fieldNames(tool.inputSchema);
      expect(fields.filter((f) => /org|company|tenant|user/i.test(f)), tool.name).toEqual([]);
    }
  });

  it("answers for the token's company when an argument names another company", async () => {
    const bUser = "someone-in-b";
    const calls: [string, Record<string, unknown>][] = [
      ["describe_schema", {}],
      ["list_orders", { limit: 20 }],
      ["get_sales_summary", { group_by: "customer", top: 10 }],
      ["answer_business_question", { question: "top_customers" }],
      ["list_company_members", {}],
    ];
    // Each tool's pair of calls runs side by side with the others': one after
    // another, the ten calls took over 20 seconds on a PC far from Neon.
    const replies = await Promise.all(
      calls.map(async ([name, args]) => {
        const [plain, smuggled] = await Promise.all([
          callTool(name, args, 1, co.a.accessToken),
          callTool(name, { ...args, ...IDENTITY_ARGS(co.bOrg, bUser) }, 2, co.a.accessToken),
        ]);
        return { name, plain, smuggled };
      }),
    );
    for (const { name, plain, smuggled } of replies) {
      // Whether the server refuses the extra fields or ignores them, the
      // answer can only ever be company A's: never B's rows, and nothing
      // different from the same call without them.
      expect(mentionsB(smuggled.result), name).toBe(false);
      if (!smuggled.result.isError) expect(smuggled.result.structuredContent, name).toEqual(plain.result.structuredContent);
    }
  });

  it("can't create an order for another company by naming it", async () => {
    // One of company B's customers and one of A's products, read by the owner.
    const bCustomer = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: co.bOrg }, async (db) => {
      const { rows } = await db.query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [co.bOrg]);
      return rows[0]!.email;
    });
    const aProduct = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: co.aOrg }, async (db) => {
      const { rows } = await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [co.aOrg]);
      return rows[0]!.name;
    });
    const order = { customer: bCustomer, lines: [{ product: aProduct, quantity: 1 }] };

    // create_order's input is strict, so naming a company or user is refused
    // outright, before anything runs.
    const smuggled = await callTool("create_order", { ...order, ...IDENTITY_ARGS(co.bOrg, "someone-in-b") }, 1, co.a.accessToken);
    expect(smuggled.result.isError).toBe(true);
    expect(smuggled.result.content[0]!.text).toMatch(/Unrecognized keys/);

    // And B's customer doesn't exist for A: refused with the same "not found"
    // words a customer that exists nowhere gets, so nothing is saved.
    const plain = await callConfirmed("create_order", order, 2, co.a.accessToken);
    expect(plain.result.isError).toBe(true);
    expect(plain.result.content[0]!.text).toMatch(/^No customer ".*" was found\./);
  });
});
