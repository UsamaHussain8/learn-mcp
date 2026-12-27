import { env, runInDurableObject, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { limitFor } from "../../src/state/rate-limit";
import { type RateKind, RATE_WINDOW_MS, type UserState } from "../../src/state/user-state";
import { userStateFor } from "../../src/state/user-state-stub";
import { callTool, rpc, type ToolResult } from "../mcp";
import { ORIGIN, type SignedIn, signUpAndConnect } from "../oauth";

// The write rate limit (step 11): at most WRITE_CALLS_PER_MINUTE calls of
// tools that change something, per user per company, in any rolling minute,
// counted in the user's UserState Durable Object. Deployed it is 20; the
// tests run with 1000 (vitest.config.ts), so the end-to-end tests below fill
// a user's count to the limit directly, then make one more call.

const TEST_LIMIT = limitFor("write");
const DARBAR = "info@datadarbar.example";
const DESK = "Oak Office Desk";

// One valid call for every write tool, so the call gets past input
// validation and reaches the rate limit. A test below fails if a tool that
// isn't read-only is missing here: add it, and give it the limit check.
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] },
  add_to_draft: { customer: DARBAR },
  clear_draft: {},
  submit_draft: {},
  update_company_settings: { currency: "USD" },
  update_company_playbook: { monthly_sales_target: 1000 },
  invite_member: { email: "newcomer@example.com", role: "member" },
  remove_member: { email: "someone@example.com" },
  add_policy_document: { file: "rate-limit.md", content: "1. A test rule." },
  bulk_import_orders: { csv: `order_ref,order_date,customer,product,quantity\nRL-1,2026-11-02,${DARBAR},${DESK},1` },
  start_sales_report: { year: 2025 },
  generate_sales_report: { year: 2025 },
  approve_report: { report_id: "00000000-0000-4000-8000-000000000000" },
};

const stubOf = (who: SignedIn) => userStateFor({ orgId: who.claims.org_id as string, userId: who.claims.sub as string });

// Records `count` write calls at `at` (ms) in the user's object, as if they
// had just been made.
async function fill(who: SignedIn, count: number, at = Date.now(), kind: RateKind = "write"): Promise<void> {
  await runInDurableObject(stubOf(who), async (_obj: UserState, state) => {
    for (let i = 0; i < count; i++) state.storage.sql.exec("INSERT INTO rate_calls (kind, at) VALUES (?, ?)", kind, at);
  });
}
async function reset(who: SignedIn): Promise<void> {
  await runInDurableObject(stubOf(who), async (_obj: UserState, state) => {
    state.storage.sql.exec("DELETE FROM rate_calls");
  });
}

let nextId = 500;
async function call(name: string, args: Record<string, unknown>, who: SignedIn): Promise<ToolResult> {
  return (await callTool(name, args, nextId++, who.accessToken)).result;
}

describe("the limit setting", () => {
  it("is 20 changes, 30 searches and 120 requests a minute unless set to a positive whole number", () => {
    for (const [kind, setting, standard] of [["write", "WRITE_CALLS_PER_MINUTE", 20], ["search", "SEARCH_CALLS_PER_MINUTE", 30], ["request", "REQUESTS_PER_MINUTE", 120]] as const) {
      for (const wrong of [undefined, "", "abc", "0", "2.5"]) expect(limitFor(kind, { [setting]: wrong })).toBe(standard);
      expect(limitFor(kind, { [setting]: "7" })).toBe(7);
    }
  });
});

describe("UserState.takeSlot", () => {
  let who: SignedIn;
  beforeAll(async () => {
    who = await signUpAndConnect("Limit");
  });

  it("lets 20 calls through in a minute, refuses the 21st and says when to retry", async () => {
    await reset(who);
    const stub = stubOf(who);
    for (let i = 0; i < 20; i++) expect(await stub.takeSlot("write", 20)).toEqual({ ok: true, remaining: 19 - i });
    const refused = await stub.takeSlot("write", 20);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(Date.parse(refused.retryAt)).toBeGreaterThan(Date.now());
  });

  it("lets exactly 20 through when 30 calls arrive at the same moment", async () => {
    // Truly simultaneous: all 30 RPC calls are sent before any answer comes
    // back. The object runs one call at a time and each check-and-count is
    // synchronous SQL, so no two calls can both see "19 used" and both take
    // the last slot.
    await reset(who);
    const stub = stubOf(who);
    const results = await Promise.all(Array.from({ length: 30 }, () => stub.takeSlot("write", 20)));
    expect(results.filter((r) => r.ok)).toHaveLength(20);
    expect(results.filter((r) => !r.ok)).toHaveLength(10);
    // Each slot was handed out once: remaining counts 19 down to 0 with no repeats.
    const remaining = results.flatMap((r) => (r.ok ? [r.remaining] : [])).sort((a, b) => a - b);
    expect(remaining).toEqual(Array.from({ length: 20 }, (_, i) => i));
    const count = await runInDurableObject(stub, async (_obj: UserState, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM rate_calls").one().n,
    );
    expect(count).toBe(20);
  });

  it("doesn't count refused calls, so waiting is enough", async () => {
    await reset(who);
    await fill(who, 20);
    const stub = stubOf(who);
    for (let i = 0; i < 5; i++) expect((await stub.takeSlot("write", 20)).ok).toBe(false);
    const count = await runInDurableObject(stub, async (_obj: UserState, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM rate_calls").one().n,
    );
    expect(count).toBe(20);
  });

  it("uses a rolling minute: calls older than 60 seconds stop counting", async () => {
    await reset(who);
    const now = Date.now();
    await fill(who, 15, now - RATE_WINDOW_MS - 1000); // over a minute ago
    await fill(who, 5, now - 30_000); // 30 seconds ago
    const stub = stubOf(who);
    // Only the 5 recent calls count, so 15 more get through, then it refuses.
    for (let i = 0; i < 15; i++) expect((await stub.takeSlot("write", 20)).ok).toBe(true);
    const refused = await stub.takeSlot("write", 20);
    expect(refused.ok).toBe(false);
    if (refused.ok) return;
    // The oldest counted calls were made 30 seconds ago, so a slot frees up in about 30.
    expect(refused.retryAfterSeconds).toBeGreaterThanOrEqual(29);
    expect(refused.retryAfterSeconds).toBeLessThanOrEqual(31);
  });
});

describe("write tools over /mcp", () => {
  let sana: SignedIn;
  let omar: SignedIn;
  beforeAll(async () => {
    sana = await signUpAndConnect("Sana");
    omar = await signUpAndConnect("Omar");
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sana.claims.org_id as string));
  });

  it("checks the limit in every tool that isn't read-only", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>("tools/list", {}, 1, sana.accessToken);
    const writeTools = reply.result!.tools.filter((t) => t.annotations?.readOnlyHint !== true).map((t) => t.name);
    expect(writeTools.sort()).toEqual(Object.keys(WRITE_CALLS).sort());

    await reset(sana);
    await fill(sana, TEST_LIMIT);
    for (const [name, args] of Object.entries(WRITE_CALLS)) {
      const result = await call(name, args, sana);
      expect(result.isError, name).toBe(true);
      const text = result.content[0]!.text;
      expect(text, name).toContain("Rate limit reached");
      expect(text, name).toMatch(/Wait \d+ seconds? \(until \d\d:\d\d:\d\d UTC\), then call /);
      expect(text, name).toContain(`call ${name} again`);
    }
  });

  it("holds for simultaneous tool calls over /mcp", async () => {
    // 5 slots left, 12 clear_draft calls sent at once as separate HTTP
    // requests (each its own Worker invocation): exactly 5 get through.
    await reset(sana);
    await fill(sana, TEST_LIMIT - 5);
    const results = await Promise.all(Array.from({ length: 12 }, () => call("clear_draft", {}, sana)));
    expect(results.filter((r) => !r.isError)).toHaveLength(5);
    expect(results.filter((r) => r.isError && r.content[0]!.text.includes("Rate limit reached"))).toHaveLength(7);
  });

  it("changes nothing when it refuses", async () => {
    await reset(sana);
    await call("clear_draft", {}, sana);
    await fill(sana, TEST_LIMIT);
    expect((await call("add_to_draft", { customer: DARBAR, lines: [{ product: DESK, quantity: 1 }] }, sana)).isError).toBe(true);
    const draft = (await call("view_draft", {}, sana)).structuredContent as { customer: string | null; lines: unknown[] };
    expect(draft.customer).toBeNull();
    expect(draft.lines).toEqual([]);
  });

  it("doesn't stop tools that only read when the changes are used up", async () => {
    await reset(sana);
    await fill(sana, TEST_LIMIT);
    expect((await call("view_draft", {}, sana)).isError).toBeFalsy();
    expect((await call("list_orders", {}, sana)).isError).toBeFalsy();
  });

  it("lets the call through again once a minute has passed", async () => {
    await reset(sana);
    await fill(sana, TEST_LIMIT, Date.now() - RATE_WINDOW_MS - 1000);
    expect((await call("add_to_draft", { customer: DARBAR }, sana)).isError).toBeFalsy();
  });

  it("limits searches on their own, and only searches", async () => {
    await reset(sana);
    await fill(sana, limitFor("search"), Date.now(), "search");
    for (const [name, args] of [["find_products", { query: "something for a meeting room wall" }], ["search_sales_policy", { question: "Can I give a discount?" }]] as const) {
      const refused = await call(name, args, sana);
      expect(refused.isError, name).toBe(true);
      expect(refused.content[0]!.text, name).toMatch(/at most \d+ searches a minute.*Wait \d+ seconds?/);
      expect((await call(name, args, omar)).isError, name).toBeFalsy();
    }
    expect((await call("list_orders", {}, sana)).isError).toBeFalsy();
    expect((await call("clear_draft", {}, sana)).isError).toBeFalsy();
  });

  it("limits requests of every kind with a 429 that says how long to wait", async () => {
    await reset(sana);
    await fill(sana, limitFor("request") - 1, Date.now(), "request");
    expect((await call("list_orders", {}, sana)).isError).toBeFalsy(); // the last one
    for (const method of ["tools/list", "tools/call", "tasks/get", "events/poll"]) {
      const response = await SELF.fetch(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${sana.accessToken}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
      });
      expect(response.status, method).toBe(429);
      const wait = Number(response.headers.get("Retry-After"));
      expect(wait, method).toBeGreaterThanOrEqual(1);
      expect(wait, method).toBeLessThanOrEqual(60);
      expect(((await response.json()) as { error: { message: string } }).error.message).toContain("Too many requests");
    }
    expect((await call("list_orders", {}, omar)).isError).toBeFalsy(); // someone else's requests don't count
    await reset(sana);
  });

  it("gives each user their own limit", async () => {
    await reset(sana);
    await fill(sana, TEST_LIMIT);
    // Sana is at the limit; Omar, in another company, is not touched by it.
    expect((await call("clear_draft", {}, sana)).isError).toBe(true);
    expect((await call("clear_draft", {}, omar)).isError).toBeFalsy();
  });
});
