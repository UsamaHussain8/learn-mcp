import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import type { Summary } from "../../src/reports/shapes";
import type { LoadedReport } from "../../src/reports/status";
import { recordRun, type RunRecord, type SavedReportRecord } from "../../src/reports/store";
import { describeRun } from "../../src/reports/status";
import { taskOf } from "../../src/reports/task-store";
import { callConfirmed, callTool, modernRpc, type ToolResult } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// generate_sales_report as an MCP task (step 14), through the real /mcp
// endpoint in the 2026-07-28 protocol, with the Workflow really running in
// the local Workers runtime.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
type TaskReply = {
  resultType: string;
  taskId: string;
  status: string;
  statusMessage?: string;
  createdAt: string;
  lastUpdatedAt: string;
  ttlMs: number | null;
  pollIntervalMs?: number;
  result?: ToolResult & { resultType: string };
};

const owner = <T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

let alice: SignedIn;
let orgId: string;
let year: number;
let outsider: SignedIn;

const generate = (who: SignedIn, capabilities: Record<string, unknown> = TASKS) =>
  modernRpc<TaskReply & ToolResult>("tools/call", { name: "generate_sales_report", arguments: { year } }, who.accessToken, capabilities);
const task = (method: string, who: SignedIn, taskId: string, extra: Record<string, unknown> = {}) =>
  modernRpc<TaskReply>(method, { taskId, ...extra }, who.accessToken, TASKS);
const status = async (who: SignedIn, reportId: string) => (await callTool("get_report_status", { report_id: reportId }, 1, who.accessToken)).result;

/** Polls tasks/get until the task ends, as a client would. */
async function untilEnded(who: SignedIn, taskId: string): Promise<TaskReply> {
  for (let i = 0; i < 80; i++) {
    const reply = await task("tasks/get", who, taskId);
    expect(reply.error).toBeUndefined();
    if (["completed", "failed", "cancelled"].includes(reply.result!.status)) return reply.result!;
    expect(reply.result!.status).toBe("working");
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new Error(`Task ${taskId} didn't end in time`);
}

beforeAll(async () => {
  alice = await signUpAndConnect("Report tasks owner");
  orgId = alice.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
  year = await owner(orgId, async (db) =>
    (
      await db.query<{ y: number }>(
        "SELECT extract(year FROM order_date)::int AS y FROM orders WHERE org_id = $1 GROUP BY 1 ORDER BY count(*) DESC LIMIT 1",
        [orgId],
      )
    ).rows[0]!.y,
  );
  outsider = await signUpAndConnect("Report tasks outsider");
});

describe("generate_sales_report for a client with Tasks", () => {
  it("is offered: the server advertises the extension", async () => {
    const reply = await modernRpc<{ capabilities: { extensions?: Record<string, unknown> } }>("server/discover", {}, alice.accessToken);
    expect(reply.result!.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/tasks"]);
    // The step 10 extension is still there beside it.
    expect(reply.result!.capabilities.extensions).toHaveProperty(["io.modelcontextprotocol/skills"]);
  });

  it("returns a handle at once, then the saved report through tasks/get, and never changes after that", async () => {
    const started = await generate(alice);
    expect(started.error).toBeUndefined();
    const handle = started.result!;
    expect(handle).toMatchObject({ resultType: "task", status: "working", ttlMs: null, pollIntervalMs: 5000 });
    expect(handle.structuredContent).toBeUndefined();
    expect(Number.isNaN(Date.parse(handle.createdAt))).toBe(false);

    // The task ID is the Workflow instance's ID: the engine knows it.
    const instance = await env.SALES_REPORTS.get(handle.taskId);
    expect(["queued", "running", "waiting"]).toContain((await instance.status()).status);

    const done = await untilEnded(alice, handle.taskId);
    expect(done, done.statusMessage).toMatchObject({ resultType: "complete", status: "completed", taskId: handle.taskId });
    const expected = await owner(orgId, async (db) =>
      (
        await db.query<{ orders: number }>("SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2", [
          orgId,
          year,
        ])
      ).rows[0]!,
    );
    expect((done.result!.structuredContent!.summary as { orders: number }).orders).toBe(expected.orders);

    // What the TaskStatus widget draws: every month, the leaders, and the company's own currency.
    const summary = done.result!.structuredContent!.summary as Summary;
    expect(summary.trend.map((t) => t.period)).toEqual(Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, "0")}`));
    expect(summary.trend.reduce((n, t) => n + t.revenue, 0)).toBeCloseTo(summary.revenue, 2);
    expect(summary.top_products[0]!.name).toBe(summary.top_product);
    expect(summary.top_customers[0]!.name).toBe(summary.top_customer);
    expect(summary.currency).toBe("PKR");

    // The step 13 status tool follows the same run, by the same ID, and says the same.
    const waiting = await status(alice, handle.taskId);
    expect(waiting.structuredContent).toMatchObject({ report_id: handle.taskId, awaiting_approval: true });
    expect(waiting.structuredContent!.summary).toEqual(done.result!.structuredContent!.summary);

    // An approval moves the run on, but a finished task stays as it was.
    await callConfirmed("approve_report", { report_id: handle.taskId }, 1, alice.accessToken);
    for (let i = 0; i < 80 && !(await status(alice, handle.taskId)).structuredContent!.finished; i++) await new Promise((r) => setTimeout(r, 500));
    expect((await status(alice, handle.taskId)).structuredContent).toMatchObject({ outcome: "published" });
    expect((await task("tasks/get", alice, handle.taskId)).result).toEqual(done);
  });

  it("shows a task only to the person who started it", async () => {
    const mine = (await generate(alice)).result!.taskId;
    const colleagues = crypto.randomUUID();
    await owner(orgId, (db) => recordRun(db, orgId, { reportId: colleagues, requestedBy: "a-colleague", year }));

    const madeUp = await task("tasks/get", alice, crypto.randomUUID());
    expect(madeUp.error).toMatchObject({ code: -32602, message: "Task not found" });
    const attempts: [string, SignedIn, string][] = [
      ["another company's", outsider, mine],
      ["a colleague's", alice, colleagues],
      ["not an ID", alice, "nonsense"],
    ];
    for (const [what, who, id] of attempts) {
      // Word for word the answer a made-up ID gets, so nothing is given away.
      for (const [method, extra] of [["tasks/get", {}], ["tasks/cancel", {}], ["tasks/update", { inputResponses: {} }]] as const) {
        const reply = await task(method, who, id, extra);
        expect(reply.result, `${method}: ${what}`).toBeUndefined();
        expect(reply.error, `${method}: ${what}`).toEqual(madeUp.error);
      }
    }
    expect((await untilEnded(alice, mine)).status).toBe("completed");
  });

  it("answers a year that hasn't started with an ordinary error, not a task", async () => {
    const future = { name: "generate_sales_report", arguments: { year: new Date().getUTCFullYear() + 1 } };
    const reply = await modernRpc<TaskReply & ToolResult>("tools/call", future, alice.accessToken, TASKS);
    expect(reply.result).toMatchObject({ isError: true });
    expect(reply.result!.taskId).toBeUndefined();
  });
});

describe("generate_sales_report for a client without Tasks", () => {
  // The same protocol without the extension, and the older protocol the other tests speak.
  it.each(["2026-07-28", "older"])("returns a report_id that get_report_status follows (%s)", async (protocol) => {
    const result =
      protocol === "older" ? (await callTool("generate_sales_report", { year }, 1, alice.accessToken)).result : (await generate(alice, {})).result!;
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result).not.toHaveProperty("taskId");
    expect(result.content[0]!.text).toContain("get_report_status");
    const reportId = result.structuredContent!.report_id as string;

    for (let i = 0; i < 80; i++) {
      const now = await status(alice, reportId);
      if (now.structuredContent!.awaiting_approval) return;
      await new Promise((r) => setTimeout(r, 750));
    }
    throw new Error("The report wasn't saved in time");
  });

  it("refuses tasks/get to a client that didn't declare the extension", async () => {
    const reply = await modernRpc("tasks/get", { taskId: crypto.randomUUID() }, alice.accessToken, {});
    expect(reply.error?.code).toBe(-32021);
  });
});

describe("taskOf: a run's task status", () => {
  const run: RunRecord = {
    report_id: "00000000-0000-4000-8000-000000000001",
    year: 2026,
    to_year: null,
    size: { orders: 900, lines: 2500, first_order: "2026-01-02", last_order: "2026-12-20" },
    current_step: "read orders page 2",
    outcome: null,
    outcome_reason: null,
    created_at: "2026-12-23T10:00:00Z",
    updated_at: "2026-12-23T10:01:00Z",
  };
  const saved: SavedReportRecord = {
    totals: {
      year: 2026,
      overall: { orders: 1, units: 2, revenue: 3 },
      by_month: [],
      by_product: [],
      other_products: { products: 0, units: 0, revenue: 0 },
      by_customer: [],
      other_customers: { customers: 0, orders: 0, revenue: 0 },
    },
    lines_read: 1,
    pages_read: 1,
    saved_at: "2026-12-23T10:02:00Z",
    approved_by: null,
    published_at: null,
  };
  const of = (status: LoadedReport["engine"]["status"], more: Partial<{ run: Partial<RunRecord>; saved: SavedReportRecord; missing: boolean; error: string }> = {}) =>
    taskOf({ run: { ...run, ...more.run }, saved: more.saved ?? null, engine: { status, error: more.error ?? null, missing: more.missing ?? false } });

  it.each(["queued", "running", "waiting", "paused"] as const)("%s is working, and says how far it is", (s) => {
    expect(of(s)).toMatchObject({ status: "working", statusMessage: "Reading orders: page 2 of 3", lastUpdatedAt: run.updated_at });
  });
  it("counts up through the steps, and never says 100% before the report is saved", () => {
    const at = (step: string | null) => describeRun({ ...run, current_step: step }, null, { status: "running", error: null }).progress!.percent;
    const steps = [null, "measure report", "read orders page 1", "read orders page 2", "read orders page 3", "save report"].map(at);
    expect(steps).toEqual([...steps].sort((a, b) => a - b));
    expect(new Set(steps).size).toBe(steps.length);
    expect(Math.max(...steps)).toBeLessThan(100);
    expect(describeRun({ ...run, current_step: "wait for approval" }, saved, { status: "waiting", error: null }).progress).toBeNull();
  });
  it("tells the widget when the user has to confirm, and only then", () => {
    const asking = { ...run, year: 2024, to_year: 2026, current_step: "wait for confirmation" };
    expect(describeRun(asking, null, { status: "waiting", error: null }).awaiting_confirmation).toBe(true);
    expect(describeRun({ ...asking, outcome: "cancelled" }, null, { status: "terminated", error: null }).awaiting_confirmation).toBe(false);
    expect(describeRun(run, null, { status: "running", error: null }).awaiting_confirmation).toBe(false);
  });
  it("gives a long report's trend by year, so the answer stays small", () => {
    const by_month = Array.from({ length: 48 }, (_, i) => ({ month: `${2023 + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`, orders: 1, units: 1, revenue: 0.1 }));
    const long = describeRun(run, { ...saved, totals: { ...saved.totals, by_month } }, { status: "waiting", error: null });
    expect(long.summary!.trend).toEqual(["2023", "2024", "2025", "2026"].map((period) => ({ period, revenue: 1.2 })));
  });
  it("a saved report is completed, even after the engine has forgotten the run", () => {
    for (const s of ["waiting", "complete", "unknown"] as const) expect(of(s, { saved })).toMatchObject({ status: "completed", lastUpdatedAt: saved.saved_at });
  });
  it("a run stopped before it saved is cancelled, with the reason", () => {
    expect(of("terminated")).toMatchObject({ status: "cancelled" });
    const left = "Stopped: the person who asked for this report is no longer a member of the company. Nothing was saved.";
    expect(of("complete", { run: { outcome: "refused", outcome_reason: left } })).toMatchObject({ status: "cancelled", statusMessage: left });
  });
  it("a crashed or lost run is failed, with an error", () => {
    expect(of("errored", { error: "A step failed." })).toMatchObject({ status: "failed", error: { code: -32603, message: "A step failed." } });
    expect(of("unknown", { missing: true })).toMatchObject({ status: "failed" });
  });
  it("an engine that can't be asked just now leaves the task working: failed would be final", () => {
    expect(of("unknown")).toMatchObject({ status: "working" });
  });
});
