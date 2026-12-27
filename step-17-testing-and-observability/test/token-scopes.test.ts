import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { auth } from "../src/auth/auth";
import { FIRST_SCOPES, LEVEL } from "../src/auth/scopes";
import { parseClaims, resolveTenant, toAuthInfo, withoutCredentials } from "../src/tenant/tenant";
import { modernRpc, rpc, type ToolResult } from "./mcp";
import { SECRET } from "./events/helpers";
import { connectToCompany, ORIGIN, type SignedIn, signUpAndConnect } from "./oauth";

// Step 16: what a token must be before /mcp accepts it, and what each level of
// scope opens. The bad tokens here are signed with this server's REAL key, with
// one claim wrong, so each test fails on that claim and not on the signature.

let user: SignedIn;
beforeAll(async () => {
  user = await signUpAndConnect("Scopes admin");
});
afterEach(() => vi.restoreAllMocks());

/** The user's own token with some claims changed (undefined removes one), signed by our key. */
async function tokenWith(changes: Record<string, unknown>, from: SignedIn = user): Promise<string> {
  const { token } = await auth.api.signJWT({ body: { payload: { ...from.claims, ...changes } } });
  return token;
}
const scoped = (level: keyof typeof LEVEL, from?: SignedIn) => tokenWith({ scope: LEVEL[level].join(" ") }, from);

function post(token: string | null, method: string, params: Record<string, unknown> = {}): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(token && { Authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
const call = (token: string, name: string, args: Record<string, unknown> = {}) => post(token, "tools/call", { name, arguments: args });

/** The scopes a WWW-Authenticate header names. */
function scopesIn(response: Response): string[] {
  return (/scope="([^"]*)"/.exec(response.headers.get("WWW-Authenticate") ?? "")?.[1] ?? "").split(" ").filter(Boolean);
}
async function expectScopeChallenge(response: Response, scopes: readonly string[]): Promise<void> {
  expect(response.status).toBe(403);
  const challenge = response.headers.get("WWW-Authenticate") ?? "";
  expect(challenge).toContain('error="insufficient_scope"');
  expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource`);
  expect(scopesIn(response).sort()).toEqual([...scopes].sort());
}

describe("the token check", () => {
  it("accepts a token whose claims are all right (so the refusals below are about the one wrong claim)", async () => {
    expect((await post(await tokenWith({}), "tools/list")).status).toBe(200);
  });

  const now = Math.floor(Date.now() / 1000);
  it.each([
    ["was issued for another server", { aud: "https://billing.example.com/mcp" }],
    ["was issued for this site, but not for /mcp", { aud: ORIGIN }],
    ["is an ID token, whose audience is the app", { aud: "some-client-id" }],
    ["names no audience", { aud: undefined }],
    ["came from another issuer", { iss: "https://evil.example.com/api/auth" }],
    ["has expired", { iat: now - 7200, exp: now - 3600 }],
  ])("answers 401 when the token %s", async (_why, changes) => {
    const response = await post(await tokenWith(changes), "tools/list");
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain("resource_metadata=");
  });

  it("answers 401 to a token whose contents were changed after signing", async () => {
    const [header, , signature] = user.accessToken.split(".");
    const payload = btoa(JSON.stringify({ ...user.claims, sub: "someone-else" })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    expect((await post(`${header}.${payload}.${signature}`, "tools/list")).status).toBe(401);
  });

  it("needs an expiry: claims without one are not accepted", () => {
    expect(parseClaims({ ...user.claims })).not.toBeNull();
    expect(parseClaims({ ...user.claims, exp: undefined })).toBeNull();
  });

  it("asks a new app for reading only, not for every scope", async () => {
    const response = await post(null, "tools/list");
    expect(response.status).toBe(401);
    expect(scopesIn(response).sort()).toEqual([...FIRST_SCOPES].sort());
  });
});

// Written out here, not read from the code, so a tool given the wrong level
// (or none) fails a test.
const TOOLS: Record<keyof typeof LEVEL, string[]> = {
  read: [
    "answer_business_question", "describe_schema", "find_products", "get_company_settings", "get_import_status", "get_report_status",
    "get_sales_summary", "list_my_companies", "list_orders", "list_recent_events", "search_sales_policy", "view_draft",
  ],
  write: ["add_to_draft", "clear_draft", "create_order", "generate_sales_report", "start_order", "start_sales_report", "submit_draft"],
  admin: [
    "add_policy_document", "approve_report", "bulk_import_orders", "invite_member", "list_company_members", "remove_member",
    "update_company_playbook", "update_company_settings",
  ],
};

describe("scopes per tool", () => {
  it("has a level for every tool the server lists", async () => {
    const reply = await rpc<{ tools: { name: string }[] }>("tools/list", {}, 1, user.accessToken);
    expect(reply.result!.tools.map((t) => t.name).sort()).toEqual(Object.values(TOOLS).flat().sort());
  });

  it("refuses everything to a token with no Stockroom scope", async () => {
    const token = await tokenWith({ scope: "openid profile" });
    await expectScopeChallenge(await post(token, "tools/list"), LEVEL.read);
    for (const tool of TOOLS.read) expect((await call(token, tool)).status, tool).toBe(403);
  });

  it.each(TOOLS.write)("%s: a read-only token gets 403 naming what it needs", async (tool) => {
    await expectScopeChallenge(await call(await scoped("read"), tool), LEVEL.write);
  });

  it.each(TOOLS.admin)("%s: read and write tokens get 403 naming what it needs", async (tool) => {
    await expectScopeChallenge(await call(await scoped("read"), tool), LEVEL.admin);
    await expectScopeChallenge(await call(await scoped("write"), tool), LEVEL.admin);
  });

  it("lets each level use its own tools", async () => {
    expect((await call(await scoped("read"), "view_draft")).status).toBe(200);
    expect((await call(await scoped("write"), "clear_draft")).status).toBe(200);
    expect((await call(await scoped("admin"), "list_company_members")).status).toBe(200);
  });

  it("stops the tool before it runs: a refused add_to_draft leaves the draft empty", async () => {
    await call(await scoped("read"), "add_to_draft", { lines: [{ product: "Oak Office Desk", quantity: 1 }] });
    const draft = await rpc<ToolResult>("tools/call", { name: "view_draft", arguments: {} }, 1, await scoped("read"));
    expect(draft.result!.structuredContent!.lines).toEqual([]);
  });

  it("answers a client on the 2026-07-28 protocol the same way", async () => {
    const response = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${await scoped("read")}`,
        "MCP-Protocol-Version": "2026-07-28", "Mcp-Method": "tools/call", "Mcp-Name": "create_order",
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: {
          name: "create_order", arguments: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientInfo": { name: "scopes-test", version: "1.0.0" },
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });
    await expectScopeChallenge(response, LEVEL.write);
  });
});

describe("methods that aren't tools", () => {
  it.each(["tasks/update", "tasks/cancel", "events/subscribe", "events/unsubscribe"])("%s needs the write scope", async (method) => {
    await expectScopeChallenge(await post(await scoped("read"), method, { taskId: crypto.randomUUID() }), LEVEL.write);
    expect((await post(await scoped("write"), method, { taskId: crypto.randomUUID() })).status).not.toBe(403);
  });

  it("finds one hidden in a batch", async () => {
    const response = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${await scoped("read")}` },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
        { jsonrpc: "2.0", id: 2, method: "events/subscribe", params: {} },
      ]),
    });
    await expectScopeChallenge(response, LEVEL.write);
  });
});

describe("a scope never replaces the role", () => {
  it("refuses a member whose app was granted the admin scope", async () => {
    const member = await signUpAndConnect("Member with admin scope");
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ?').bind("member", member.claims.sub).run();
    const token = await scoped("admin", member);
    for (const [name, args] of [
      ["invite_member", { email: "new@example.com", role: "member" }],
      ["list_company_members", {}],
    ] as const) {
      const reply = await rpc<ToolResult>("tools/call", { name, arguments: args }, 1, token);
      expect(reply.result!.isError, name).toBe(true);
      expect(reply.result!.content[0]!.text, name).toContain("403 Forbidden");
    }
  });
});

describe("asking for more access", () => {
  it("gives an app that started with reading a new token once the person allows changes", async () => {
    const first = await signUpAndConnect("Step up", FIRST_SCOPES.join(" "));
    expect(first.claims.scope).toBe(FIRST_SCOPES.join(" "));
    const refused = await call(first.accessToken, "clear_draft");
    await expectScopeChallenge(refused, LEVEL.write);

    const row = await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(first.claims.sub).first<{ email: string }>();
    const more = await connectToCompany(row!.email, first.claims.org_id as string, scopesIn(refused).join(" "));
    expect((await call(more.accessToken, "clear_draft")).status).toBe(200);
    await expectScopeChallenge(await call(more.accessToken, "list_company_members"), LEVEL.admin);
  });
});

describe("ChatGPT, which can't use the 403", () => {
  const CHATGPT = "https://chatgpt.com/oauth/client.json";
  const reader = (azp: string) => tokenWith({ azp, scope: LEVEL.read.join(" ") });

  it("is told what to ask for in a tool result, and the tool still doesn't run", async () => {
    for (const [name, level] of [["clear_draft", "write"], ["list_company_members", "admin"]] as const) {
      const response = await call(await reader(CHATGPT), name);
      expect(response.status).toBe(200);
      const reply = (await response.json()) as { id: number; result: ToolResult & { _meta: Record<string, string[]> } };
      expect(reply.id).toBe(1);
      expect(reply.result.isError).toBe(true);
      expect(JSON.stringify(reply.result.content)).not.toContain("@");
      const challenge = reply.result._meta["mcp/www_authenticate"]![0]!;
      expect(challenge).toContain('error="insufficient_scope"');
      expect(challenge).toContain("error_description=");
      expect(challenge).toContain("resource_metadata=");
      expect(/ scope="([^"]*)"/.exec(challenge)![1]!.split(" ").sort()).toEqual([...LEVEL[level]].sort());
    }
  });

  it("still works as usual for tools it may use, and gets the plain 401 for a bad token", async () => {
    expect((await rpc<ToolResult>("tools/call", { name: "list_my_companies", arguments: {} }, 1, await reader(CHATGPT))).result!.isError).toBeFalsy();
    expect((await call("wrong", "clear_draft")).status).toBe(401);
  });

  it("is the only one: every other app, also one with a look-alike address, gets the 403", async () => {
    for (const azp of ["https://claude.ai/oauth/mcp-oauth-client-metadata", "https://chatgpt.com.evil.example/oauth/client.json", "http://chatgpt.com/oauth/client.json", "chatgpt.com"]) {
      await expectScopeChallenge(await call(await reader(azp), "clear_draft"), LEVEL.write);
    }
  });

  it("finds every tool's scopes in the tool list, and they are the ones the server checks", async () => {
    type Listed = { name: string; _meta?: { ui?: unknown; securitySchemes?: { type: string; scopes: string[] }[] } };
    const { tools } = (await rpc<{ tools: Listed[] }>("tools/list", {}, 1, user.accessToken)).result!;
    expect(tools.length).toBeGreaterThan(20);
    const identityOnly = await tokenWith({ scope: LEVEL.read.join(" ") });
    for (const tool of tools) {
      const [scheme] = tool._meta?.securitySchemes ?? [];
      expect(scheme?.type, tool.name).toBe("oauth2");
      const response = await call(identityOnly, tool.name);
      expect(response.status === 403 ? scopesIn(response).sort() : [...LEVEL.read], tool.name).toEqual([...scheme!.scopes].sort());
      await response.body?.cancel();
    }
    expect(tools.find((t) => t.name === "list_orders")!._meta!.ui).toBeTruthy(); // the widget link is still there
  });
});

describe("the user's token stays here", () => {
  it("is not in what the tools are given", async () => {
    const verified = parseClaims(user.claims)!;
    const tenant = (await resolveTenant(env.DB, verified, "req"))!;
    expect(JSON.stringify(toAuthInfo(verified, tenant, `${ORIGIN}/mcp`))).not.toContain(user.accessToken);

    const passedOn = withoutCredentials(
      new Request(`${ORIGIN}/mcp`, { method: "POST", body: "{}", headers: { Authorization: `Bearer ${user.accessToken}`, DPoP: "proof", Cookie: "session=1", Accept: "application/json" } }),
    );
    expect(passedOn.headers.get("Authorization")).toBeNull();
    expect(passedOn.headers.get("DPoP")).toBeNull();
    expect(passedOn.headers.get("Cookie")).toBeNull();
    expect(passedOn.headers.get("Accept")).toBe("application/json");
    expect(await passedOn.text()).toBe("{}");
  });

  it("is in no request this server makes while a webhook is subscribed", async () => {
    const sent: string[] = [];
    const real = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input as RequestInfo, init as RequestInit);
      sent.push(`${request.url} ${JSON.stringify([...request.headers])} ${await request.clone().text()}`);
      if (request.url.startsWith("https://cloudflare-dns.com/")) return Response.json({ Answer: request.url.includes("type=AAAA") ? [] : [{ type: 1, data: "172.66.147.243" }] });
      if (request.url.startsWith("https://hooks.")) return Response.json({ challenge: ((await request.json()) as { challenge: string }).challenge });
      return real(input as RequestInfo, init as RequestInit);
    });
    const reply = await modernRpc(
      "events/subscribe",
      { name: "order.created", arguments: {}, cursor: null, delivery: { mode: "webhook", url: "https://hooks.stockroom-client.com/scopes", secret: SECRET } },
      user.accessToken,
    );
    expect(reply.error).toBeUndefined();
    expect(sent.some((s) => s.startsWith("https://hooks."))).toBe(true);
    for (const s of sent) expect(s).not.toContain(user.accessToken);
  });
});
