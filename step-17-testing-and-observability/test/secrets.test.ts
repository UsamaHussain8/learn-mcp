import { env, SELF } from "cloudflare:test";
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { betterAuth } from "better-auth";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { auditExtension } from "../src/audit/calls";
import { buildAuthOptions } from "../src/auth/options";
import { safeLogFields } from "../src/safe-log";
import type { Tenant } from "../src/tenant/tenant";
import { company } from "./events/helpers";
import { callTool, modernRpc, rpc } from "./mcp";

// No secret in logs, errors or tool results (SECURITY.md, risk 13).

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function listen(): string[] {
  const said: string[] = [];
  for (const how of ["log", "warn", "error", "info", "debug"] as const) vi.spyOn(console, how).mockImplementation((...a) => void said.push(a.map(String).join(" ")));
  return said;
}

describe("the safe logger", () => {
  it.each([
    ["a database address", "connect failed: postgresql://stockroom_connector:hunter2secret@ep-x.neon.tech/db", "hunter2secret"],
    ["a password setting", "bad option password=hunter2secret", "hunter2secret"],
    ["a token in JSON", '{"access_token":"hunter2secret"}', "hunter2secret"],
    ["an Authorization header", "got Bearer hunter2secret", "hunter2secret"],
    ["a signed token", "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0.c2ln is expired", "eyJzdWIiOiJ4In0"],
    ["a webhook secret", "key whsec_aHVudGVyMg== refused", "aHVudGVyMg"],
    ["a Neon key", "napi_abc123 refused", "abc123"],
    ["a long random value", "value 9f8e7d6c5b4a39281706f5e4d3c2b1a09f8e7d6c", "9f8e7d6c5b4a"],
    ["an email address", "no user sara.ahmed@customer.example here", "sara.ahmed"],
  ])("hides %s", (_what, message, secret) => {
    expect(JSON.stringify(safeLogFields(new Error(message)))).not.toContain(secret);
    expect(JSON.stringify(safeLogFields(Object.assign(new Error(message), { code: "08006" })))).not.toContain(secret);
  });

  it("keeps what you need to fix the problem", () => {
    const id = crypto.randomUUID();
    expect(safeLogFields(new Error(`connection timed out for run ${id}`))).toEqual({ error: `connection timed out for run ${id}` });
  });
});

describe("a tool that throws", () => {
  it("tells the app nothing of the error, and the log only the safe part", async () => {
    const tenant: Tenant = { orgId: "org", userId: "user", role: "admin", tier: "shared", database: "HYPERDRIVE", clientId: "app", requestId: "request" };
    const said = listen();
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "test", version: "1" }, { extensions: [auditExtension(tenant)] });
      server.registerTool("breaks", { description: "Breaks.", inputSchema: z.object({}) }, () => {
        throw new Error("refused by postgresql://owner:hunter2secret@host/db for sara@customer.example");
      });
      return server;
    }, { route: "/mcp" });
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "breaks", arguments: {} } }),
      }),
    );
    const body = await response.text();
    expect(body).toContain("Something went wrong in breaks");
    for (const text of [body, said.join("\n")]) {
      expect(text).not.toContain("hunter2secret");
      expect(text).not.toContain("sara@");
    }
    expect(said.join("\n")).toContain("tool_threw");
  });
});

describe("the whole server", () => {
  it("shows no secret in any answer or log line, whatever is called", async () => {
    const said = listen();
    const who = await company("Sweep");
    const password = decodeURIComponent(new URL(env.HYPERDRIVE.connectionString).password);
    const secrets = { signIn: env.BETTER_AUTH_SECRET, confirmation: env.CONFIRMATION_KEY, database: password, access: who.accessToken, refresh: who.refreshToken! };
    for (const [name, value] of Object.entries(secrets)) expect(value?.length, name).toBeGreaterThan(10);

    const answers: string[] = [];
    const tools = (await rpc<{ tools: { name: string }[] }>("tools/list", {}, 1, who.accessToken)).result!.tools;
    // Each tool with no arguments: some answer, some refuse, all pass our code or the schema check.
    // Side by side, because one after another takes minutes.
    answers.push(...(await Promise.all(tools.map(({ name }) => callTool(name, {}, 1, who.accessToken)))).map((a) => JSON.stringify(a)));
    for (const [name, args] of [
      ["list_orders", { limit: 5 }],
      ["get_sales_summary", { group_by: "month" }],
      ["find_products", { query: "a chair for long days" }],
      ["invite_member", { email: "someone@example.com" }],
      ["create_order", { customer: "postgresql://a:b@c", lines: [{ product: "x", quantity: 1 }] }],
    ] as const) answers.push(JSON.stringify(await callTool(name, args, 1, who.accessToken)));
    for (const method of ["server/discover", "resources/list", "skills/list", "events/list"]) answers.push(JSON.stringify(await modernRpc(method, {}, who.accessToken)));

    expect(tools.length).toBeGreaterThan(20);
    expect(said.length).toBeGreaterThan(tools.length); // the logs were really heard
    for (const [name, secret] of Object.entries(secrets)) {
      expect(answers.join("\n"), `${name} in an answer`).not.toContain(secret);
      expect(said.join("\n"), `${name} in the logs`).not.toContain(secret);
    }
    // Nor our internal note of how a call ended.
    expect(answers.join("\n")).not.toContain("stockroom/result");
  }, 240_000);
});

describe("replacing BETTER_AUTH_SECRET after a leak (SECURITY.md, Replacing a secret)", () => {
  it("needs the old signing keys deleted; then old tokens stop, and new ones work", async () => {
    const who = await company("Rotate");
    expect((await callTool("view_draft", {}, 1, who.accessToken)).result.isError).toBeFalsy();
    const withNewSecret = () => betterAuth(buildAuthOptions({ db: env.DB, secret: "a-new-secret-that-is-at-least-32-characters-long", baseURL: "https://example.com" }));
    const sign = () => withNewSecret().api.signJWT({ body: { payload: { sub: "x" } } });

    // The private keys in D1 are locked with the old secret.
    await expect(sign()).rejects.toThrow();
    await env.DB.prepare('DELETE FROM "jwks"').run();
    expect((await sign()).token).toMatch(/^eyJ/);

    // A running Worker remembers the public keys for up to five minutes.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 6 * 60_000 });
    const response = await SELF.fetch("https://example.com/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${who.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(response.status).toBe(401);
  });
});
