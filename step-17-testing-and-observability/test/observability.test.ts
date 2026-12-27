import { env, SELF } from "cloudflare:test";
import { tracing } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCOPE } from "../src/auth/scopes";
import { forTenant } from "../src/db/for-tenant";
import { errorWord, inSpan } from "../src/spans";
import { databaseError, ERROR_KEY, RESULT_KEY, toolError } from "../src/answers/errors";
import { handleImportBatch } from "../src/imports/consumer";
import { company, fakeMessage } from "./events/helpers";
import { callTool, modernRpc } from "./mcp";
import { connectToCompany, ORIGIN } from "./oauth";

// Logs and traces (step 17): every tool call leaves one line that says who,
// what, how long and how it ended, the spans are there and nested in the right
// call, and neither ever holds what a user sent.

type Line = Record<string, unknown>;

/** Everything logged from now on, as [level, line]. */
function listen(): { level: string; line: Line }[] {
  const heard: { level: string; line: Line }[] = [];
  for (const level of ["log", "warn", "error"] as const) {
    vi.spyOn(console, level).mockImplementation((text: unknown) => {
      try {
        heard.push({ level, line: JSON.parse(String(text)) as Line });
      } catch {
        heard.push({ level, line: { notJson: String(text) } });
      }
    });
  }
  return heard;
}

/** Every span made from now on: its name and all the facts put on it. */
function watchSpans(): { name: string; facts: Line }[] {
  const spans: { name: string; facts: Line }[] = [];
  const real = tracing.enterSpan.bind(tracing) as (name: string, work: (span: Span) => unknown) => unknown;
  vi.spyOn(tracing, "enterSpan").mockImplementation(((name: string, work: (span: Span) => unknown) => {
    const seen = { name, facts: {} as Line };
    spans.push(seen);
    return real(name, (span) => {
      const set = span.setAttributes.bind(span);
      span.setAttributes = ((facts: Line) => {
        Object.assign(seen.facts, facts);
        return set(facts as Parameters<Span["setAttributes"]>[0]);
      }) as Span["setAttributes"];
      return work(span);
    });
  }) as typeof tracing.enterSpan);
  return spans;
}

afterEach(() => void vi.restoreAllMocks());

describe("the tool_call line", () => {
  it("is written once for each call, with who, which tool, how long, how it ended and the kind of error", async () => {
    const who = await company("Observed");
    const email = (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(who.userId).first<{ email: string }>())!.email;
    const readOnly = await connectToCompany(email, who.orgId, `${SCOPE.read} offline_access`);
    const heard = listen();

    await callTool("list_orders", { limit: 1 }, 1, who.accessToken);
    await callTool("list_orders", { limit: 9_999 }, 2, who.accessToken); // stopped by the schema
    await callTool("add_to_draft", { customer: "nobody@nowhere.example" }, 3, who.accessToken); // stopped by a rule
    await modernRpc("tools/call", { name: "planted_tool_name", arguments: {} }, who.accessToken);
    await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${readOnly.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/call", params: { name: "clear_draft", arguments: {} } }),
    });

    const calls = heard.map((h) => h.line).filter((l) => l.event === "tool_call");
    expect(calls.map((l) => [l.tool, l.result, l.errorType])).toEqual([
      ["list_orders", "ok", null],
      ["list_orders", "refused", "invalid_arguments"],
      ["add_to_draft", "refused", "rule_broken"],
      ["unknown_tool", "refused", "unknown_tool"],
      ["clear_draft", "denied", "missing_scope"],
    ]);
    for (const l of calls) {
      // Exactly these fields: a new one is a decision, not an accident.
      expect(Object.keys(l).sort()).toEqual(["app", "durationMs", "errorType", "event", "orgId", "requestId", "result", "tool", "userId"]);
      expect(l).toMatchObject({ userId: who.userId, orgId: who.orgId });
      expect(l.durationMs).toBeGreaterThanOrEqual(0);
    }
    expect(calls[0]!.durationMs).toBeGreaterThan(0); // it waited for the database
    expect(new Set(calls.map((l) => l.requestId)).size).toBe(5);
    for (const planted of ["nobody@nowhere.example", "planted_tool_name", email, who.accessToken]) expect(JSON.stringify(heard)).not.toContain(planted);
  });

  it("says which part broke, at error level, and the app never sees that word", async () => {
    const who = await company("Broken");
    const heard = listen();
    const answer = databaseError("list_orders", Object.assign(new Error("planted.person@secret-customer.example"), { code: "23505", table: "customers" }));
    expect(answer._meta).toEqual({ [RESULT_KEY]: "failed", [ERROR_KEY]: "database" });
    expect(toolError("No.")._meta).toEqual({ [RESULT_KEY]: "refused", [ERROR_KEY]: "rule_broken" });
    expect(toolError("No.", "denied")._meta[ERROR_KEY]).toBe("not_allowed");
    vi.restoreAllMocks();

    const later = listen();
    vi.spyOn(env.SALES_REPORTS, "create").mockRejectedValue(new Error("planted.person@secret-customer.example"));
    const { result } = (await callTool("start_sales_report", {}, 1, who.accessToken)) as { result: { isError?: boolean; _meta?: Line } };
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("stockroom/");
    const call = later.find((h) => h.line.event === "tool_call")!;
    expect(call.level).toBe("error");
    expect(call.line).toMatchObject({ tool: "start_sales_report", result: "failed", errorType: "workflow" });
    expect(later.some((h) => h.line.event === "report_start_failed" && h.line.requestId === call.line.requestId)).toBe(true);
    expect(JSON.stringify([...heard, ...later])).not.toContain("planted.person");
  });
});

describe("spans", () => {
  it("a tool call has one, with the database and workflow work it caused, all under the same request", async () => {
    const who = await company("Traced");
    const spans = watchSpans();
    await callTool("start_sales_report", {}, 1, who.accessToken);
    const call = spans.find((s) => s.name === "tool.call")!;
    expect(call.facts).toMatchObject({ "stockroom.tool": "start_sales_report", "stockroom.result": "ok", "stockroom.user_id": who.userId, "stockroom.org_id": who.orgId });
    const requestId = call.facts["stockroom.request_id"];
    expect(requestId).toMatch(/^[0-9a-f-]{36}$/);
    for (const name of ["db.transaction", "workflow.start"]) {
      expect(spans.some((s) => s.name === name && s.facts["stockroom.request_id"] === requestId)).toBe(true);
    }
    // The run itself starts later, in its own trace, and carries the same ID.
    await vi.waitFor(() => expect(spans.some((s) => s.name === "workflow.step" && s.facts["stockroom.request_id"] === requestId)).toBe(true), { timeout: 60_000, interval: 250 });
    expect(JSON.stringify(spans)).not.toMatch(/postgres(ql)?:\/\//);
  });

  it("a queue message has one, with the request that queued it, its try and its outcome", async () => {
    const who = await company("Queued");
    const spans = watchSpans();
    const requestId = crypto.randomUUID();
    const body = { tenant: { orgId: who.orgId, userId: who.userId, requestId }, importId: crypto.randomUUID(), part: 1, rows: [{ row: 2, values: ["A1", "2026-01-02", "planted.person@secret-customer.example", "Desk", "1"] }] };
    await handleImportBatch({ messages: [fakeMessage(body)] });
    const message = spans.find((s) => s.name === "queue.message")!;
    expect(message.facts).toMatchObject({ "stockroom.org_id": who.orgId, "stockroom.request_id": requestId, "stockroom.import_id": body.importId, "stockroom.outcome": "dropped" });
    expect(message.facts["stockroom.attempt"]).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(spans)).not.toContain("planted.person");
  });

  it("a failed transaction is marked with the error's code and never its message", async () => {
    const who = await company("Failed");
    const spans = watchSpans();
    const work = forTenant({ orgId: who.orgId, database: "HYPERDRIVE" }, (db) => db.query("SELECT 'planted.person@secret-customer.example'::int"));
    await expect(work).rejects.toThrow("planted.person"); // the message does hold the value
    // Only the spans that failed: earlier tests' background work may add good ones here.
    const failed = spans.filter((s) => s.facts["error.type"] !== undefined);
    expect(failed.map((s) => [s.name, s.facts["error.type"]])).toEqual([["db.transaction", "22P02"], ["db.work", "22P02"]]);
    expect(failed[0]!.facts["stockroom.org_id"]).toBe(who.orgId);
    expect(JSON.stringify(spans)).not.toContain("planted.person");
  });

  it("hand on the result or the error, and take one safe word from an error", async () => {
    await expect(inSpan("test", {}, async () => 7)).resolves.toBe(7);
    const err = new TypeError("secret");
    await expect(inSpan("test", {}, () => Promise.reject(err))).rejects.toBe(err);
    expect(errorWord(err)).toBe("TypeError");
    expect(errorWord(Object.assign(new Error("x"), { code: "a@b.example" }))).toBe("Error");
    expect(errorWord("thrown text")).toBe("unknown");
  });
});
