import { env, introspectWorkflow, introspectWorkflowInstance, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { CONFIRMATION_EVENT, type ReportParams } from "../../src/reports/params";
import { checkConfirmation, checkNoAnswer, defaultReportDeps, measureReport, ReportRefused, saveReport } from "../../src/reports/steps";
import { cancelRun, readRun, recordRun } from "../../src/reports/store";
import { CONFIRM_KEY } from "../../src/reports/task-store";
import { computeTotals } from "../../src/reports/totals";
import { modernRpc, type ToolResult } from "../mcp";
import { connectToCompany, ORIGIN, type SignedIn, signUpAndConnect } from "../oauth";

// Step 14: cancelling a report task, and the confirmation a report over more
// than a year waits for, through the real /mcp endpoint with the Workflow
// really running in the local Workers runtime.

const TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };
const TASKS_AND_FORMS = { ...TASKS, elicitation: { form: {} } };
type Form = { method: string; params: { mode: string; message: string; requestedSchema: { required: string[]; properties: Record<string, { type: string }> } } };
type Reply = ToolResult & {
  taskId: string;
  status: string;
  statusMessage?: string;
  inputRequests?: Record<string, Form>;
  result?: ToolResult;
};

const owner = <T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

let alice: SignedIn;
let orgId: string;
let outsider: SignedIn;
let firstYear: number;
let year: number;

const task = (method: string, who: SignedIn, taskId: string, extra: Record<string, unknown> = {}) =>
  modernRpc<Reply>(method, { taskId, ...extra }, who.accessToken, TASKS_AND_FORMS);
const answer = (who: SignedIn, taskId: string, response: unknown) => task("tasks/update", who, taskId, { inputResponses: { [CONFIRM_KEY]: response } });
const generate = (who: SignedIn, args: Record<string, unknown>, capabilities: Record<string, unknown> = TASKS_AND_FORMS) =>
  modernRpc<Reply>("tools/call", { name: "generate_sales_report", arguments: args }, who.accessToken, capabilities);
const runOf = (who: SignedIn, reportId: string) =>
  owner(who.claims.org_id as string, (db) => readRun(db, who.claims.org_id as string, who.claims.sub as string, reportId));
const engineStatus = async (id: string) => (await (await env.SALES_REPORTS.get(id)).status()).status;
const savedRows = (org: string, reportId: string) =>
  owner(org, async (db) => (await db.query("SELECT 1 FROM sales_reports WHERE org_id = $1 AND report_id = $2", [org, reportId])).rowCount);

/** Repeats a read until it gives something. */
async function until<T>(what: string, read: () => Promise<T | false | null | undefined>): Promise<T> {
  for (let i = 0; i < 80; i++) {
    const found = await read();
    if (found) return found;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for: ${what}`);
}
const untilStatus = (who: SignedIn, taskId: string, status: string) =>
  until(`${taskId} to be ${status}`, async () => {
    const reply = await task("tasks/get", who, taskId);
    expect(reply.error).toBeUndefined();
    const now = reply.result!;
    if (now.status !== status && ["completed", "failed", "cancelled"].includes(now.status)) throw new Error(`${now.status}: ${now.statusMessage}`);
    return now.status === status && now;
  });

/** Starts a report over two years and returns it once it asks. */
async function asking(who: SignedIn): Promise<Reply> {
  const started = await generate(who, { year: firstYear, to_year: year });
  expect(started.error).toBeUndefined();
  return untilStatus(who, started.result!.taskId, "input_required");
}

/** A second person in alice's company, connected to it. `elsewhere` is the same person connected to their own company. */
async function colleague(): Promise<{ who: SignedIn; elsewhere: SignedIn; remove: () => Promise<unknown> }> {
  const person = await signUpAndConnect("Report colleague");
  const userId = person.claims.sub as string;
  const email = (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(userId).first<{ email: string }>())!.email;
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, "member", new Date().toISOString())
    .run();
  const who = await connectToCompany(email, orgId);
  return { who, elsewhere: person, remove: () => env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(userId, orgId).run() };
}

beforeAll(async () => {
  alice = await signUpAndConnect("Report confirmation owner");
  orgId = alice.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
  year = await owner(orgId, async (db) => (await db.query<{ y: number }>("SELECT max(extract(year FROM order_date))::int AS y FROM orders WHERE org_id = $1", [orgId])).rows[0]!.y);
  firstYear = year - 1;
  // One order in the year before, so both years have something to add up.
  await owner(orgId, (db) =>
    db.query(
      `UPDATE orders SET order_date = make_date($2, 12, 31)
       WHERE org_id = $1 AND order_id = (SELECT min(o.order_id) FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id WHERE o.org_id = $1)`,
      [orgId, firstYear],
    ),
  );
  outsider = await signUpAndConnect("Report confirmation outsider");
});

describe("a report over more than a year", () => {
  it("states its size in a form, then makes the report once the person confirms", async () => {
    const expected = await owner(orgId, async (db) =>
      (
        await db.query<{ orders: number; lines: number; cents: string }>(
          `SELECT count(DISTINCT o.order_id)::int AS orders, count(*)::int AS lines, sum(round(i.quantity * i.unit_price * 100))::bigint::text AS cents
           FROM orders o JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
           WHERE o.org_id = $1 AND extract(year FROM o.order_date) BETWEEN $2 AND $3`,
          [orgId, firstYear, year],
        )
      ).rows[0]!,
    );
    const asked = await asking(alice);
    expect(Object.keys(asked.inputRequests!)).toEqual([CONFIRM_KEY]);
    const form = asked.inputRequests![CONFIRM_KEY]!;
    expect(form).toMatchObject({ method: "elicitation/create", params: { mode: "form", requestedSchema: { required: ["confirm"], properties: { confirm: { type: "boolean" } } } } });
    expect(form.params.message).toContain(`${firstYear} to ${year}`);
    expect(form.params.message).toContain(`${expected.orders} orders (${expected.lines} order lines)`);
    expect(form.params.message).toContain(`from ${firstYear}-12-31`);

    // It really waits: nothing is read or saved until the answer.
    expect(await savedRows(orgId, asked.taskId)).toBe(0);
    // An answer to a question nobody asked is ignored; one that isn't an answer is an error. Neither moves it on.
    expect((await task("tasks/update", alice, asked.taskId, { inputResponses: { other: { action: "accept", content: { confirm: true } } } })).error).toBeUndefined();
    expect((await answer(alice, asked.taskId, { action: "accept", content: {} })).error?.code).toBe(-32602);
    expect((await task("tasks/get", alice, asked.taskId)).result!.status).toBe("input_required");

    expect((await answer(alice, asked.taskId, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    // Answered: it stops asking at once, and a second, different answer changes nothing.
    expect((await task("tasks/get", alice, asked.taskId)).result!.inputRequests).toBeUndefined();
    expect((await answer(alice, asked.taskId, { action: "decline" })).error).toBeUndefined();

    const done = await untilStatus(alice, asked.taskId, "completed");
    expect(done.result!.structuredContent).toMatchObject({ year: firstYear, to_year: year, summary: { orders: expected.orders, revenue: Number(expected.cents) / 100 } });
  });

  it.each([
    ["declines", { action: "decline" }],
    ["closes the form", { action: "cancel" }],
    ["answers no", { action: "accept", content: { confirm: false } }],
  ])("is cancelled, and saves nothing, when the person %s", async (_what, response) => {
    const { taskId } = await asking(alice);
    await answer(alice, taskId, response);
    const ended = await untilStatus(alice, taskId, "cancelled");
    expect(ended.statusMessage).toContain("chose not to go ahead");
    expect(await savedRows(orgId, taskId)).toBe(0);
  });

  it("takes the answer only from the company and person who started it", async () => {
    const { taskId } = await asking(alice);
    const { who } = await colleague();
    for (const someone of [outsider, who]) {
      const reply = await answer(someone, taskId, { action: "accept", content: { confirm: true } });
      expect(reply.error).toMatchObject({ code: -32602, message: "Task not found" });
    }
    expect((await task("tasks/get", alice, taskId)).result!.status).toBe("input_required");

    // Sent straight to the run, as a forged event would be: the run checks for itself.
    const forged = { tenant: { orgId, userId: who.claims.sub as string, requestId: "test" }, confirmed: true };
    await (await env.SALES_REPORTS.get(taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload: forged });
    expect((await untilStatus(alice, taskId, "cancelled")).statusMessage).toContain("didn't come from the person who asked");
    expect(await savedRows(orgId, taskId)).toBe(0);
  });

  it("is cancelled with the reason when the person was removed while it waited", async () => {
    const { who, remove } = await colleague();
    const { taskId } = await asking(who);
    await remove();

    // They can't answer any more: the server refuses their token before any task is looked up.
    const refused = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${who.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tasks/update", params: { taskId, inputResponses: {} } }),
    });
    expect(refused.status).toBe(403);

    // An answer accepted a moment before the removal reaches the run after it.
    const payload = { tenant: { orgId, userId: who.claims.sub as string, requestId: "test" }, confirmed: true };
    await (await env.SALES_REPORTS.get(taskId)).sendEvent({ type: CONFIRMATION_EVENT, payload });
    const run = await until("the run to end", async () => {
      const now = await runOf(who, taskId);
      return now?.outcome ? now : null;
    });
    expect(run.outcome_reason).toContain("no longer a member of the company");
    expect(await savedRows(orgId, taskId)).toBe(0);
  });

  it("is cancelled when nobody answers in time", async () => {
    const reportId = crypto.randomUUID();
    const userId = alice.claims.sub as string;
    await owner(orgId, (db) => recordRun(db, orgId, { reportId, requestedBy: userId, year: firstYear, toYear: year }));
    // The 24-hour wait times out at once, instead of waiting a day.
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for confirmation" });
    });
    await env.SALES_REPORTS.create({ id: reportId, params: { tenant: { orgId, userId, requestId: "test" }, reportId, year: firstYear, toYear: year } });
    await instance.waitForStatus("complete");
    const ended = (await task("tasks/get", alice, reportId)).result!;
    expect(ended.status).toBe("cancelled");
    expect(ended.statusMessage).toContain("nobody confirmed this report within 24 hours");
    expect(await savedRows(orgId, reportId)).toBe(0);
  });

  it("asks for one year at a time from a client that can't show the form", async () => {
    for (const capabilities of [{}, TASKS, { ...TASKS, elicitation: { url: {} } }]) {
      const reply = await generate(alice, { year: firstYear, to_year: year }, capabilities);
      expect(reply.result).toMatchObject({ isError: true });
      expect(reply.result!.content[0]!.text).toContain("one report per year");
    }
    // The same year twice is one year, so there is nothing to confirm.
    expect((await generate(alice, { year, to_year: year }, {})).result!.isError).toBeFalsy();
    const backwards = await generate(alice, { year, to_year: firstYear });
    expect(backwards.result).toMatchObject({ isError: true });
  });
});

describe("a task ID from another company", () => {
  it("is refused by get, update and cancel, and the run goes on as if nobody had asked", async () => {
    // The hardest case is the same person: they started the task in alice's
    // company, then connect to their own. The user matches; the company doesn't.
    const { who, elsewhere } = await colleague();
    expect(elsewhere.claims.sub).toBe(who.claims.sub);
    expect(elsewhere.claims.org_id).not.toBe(who.claims.org_id);
    const { taskId } = await asking(who);
    const before = (await task("tasks/get", who, taskId)).result;

    for (const [name, someone] of [["the same person in another company", elsewhere], ["a stranger", outsider]] as const) {
      const madeUp = (await task("tasks/get", someone, crypto.randomUUID())).error;
      expect(madeUp).toMatchObject({ code: -32602, message: "Task not found" });
      const replies = {
        get: await task("tasks/get", someone, taskId),
        update: await answer(someone, taskId, { action: "accept", content: { confirm: true } }),
        cancel: await task("tasks/cancel", someone, taskId),
      };
      for (const [method, reply] of Object.entries(replies)) {
        expect(reply.result, `${method}: ${name}`).toBeUndefined();
        // The same answer as for an ID that never existed, so it gives nothing away.
        expect(reply.error, `${method}: ${name}`).toEqual(madeUp);
      }
    }

    expect((await task("tasks/get", who, taskId)).result).toEqual(before);
    expect(await engineStatus(taskId)).not.toBe("terminated");
    // Its owner can still finish it.
    await answer(who, taskId, { action: "accept", content: { confirm: true } });
    await untilStatus(who, taskId, "completed");
  }, 180_000);
});

describe("tasks/cancel", () => {
  it("terminates a run that is in the middle of reading orders", async () => {
    // The first read fails three times, so the run is held in its waits before
    // the retries (10, 20 and 40 seconds): the cancel lands while it is working.
    await using runs = await introspectWorkflow(env.SALES_REPORTS);
    await runs.modifyAll(async (m) => {
      await m.mockStepError({ name: "read orders page 1" }, new Error("The database is busy"), 3);
    });
    const { taskId } = (await generate(alice, { year })).result!;
    await until("the run to be past its first steps", async () => (await runOf(alice, taskId))?.current_step === "measure report");
    expect((await task("tasks/get", alice, taskId)).result!.status).toBe("working");

    expect((await task("tasks/cancel", alice, taskId)).error).toBeUndefined();
    await until("the instance to be terminated", async () => (await engineStatus(taskId)) === "terminated");

    // It stopped where it was: no order was read and nothing was saved.
    expect((await runOf(alice, taskId))!).toMatchObject({ outcome: "cancelled", current_step: "measure report" });
    expect(await savedRows(orgId, taskId)).toBe(0);
    expect((await task("tasks/get", alice, taskId)).result).toMatchObject({ status: "cancelled" });
  });

  it("terminates the Workflow instance, and the task stays cancelled", async () => {
    const { taskId } = await asking(alice);
    // Someone else's cancel does nothing.
    expect((await task("tasks/cancel", outsider, taskId)).error?.code).toBe(-32602);
    expect(await engineStatus(taskId)).not.toBe("terminated");

    expect((await task("tasks/cancel", alice, taskId)).error).toBeUndefined();
    await until("the instance to be terminated", async () => (await engineStatus(taskId)) === "terminated");
    const cancelled = (await task("tasks/get", alice, taskId)).result!;
    expect(cancelled).toMatchObject({ status: "cancelled" });
    expect(cancelled.statusMessage).toContain("cancelled it");
    expect(await runOf(alice, taskId)).toMatchObject({ outcome: "cancelled" });

    // Again, and an answer that comes too late: acknowledged, nothing changes.
    expect((await task("tasks/cancel", alice, taskId)).error).toBeUndefined();
    expect((await answer(alice, taskId, { action: "accept", content: { confirm: true } })).error).toBeUndefined();
    expect((await task("tasks/get", alice, taskId)).result).toEqual(cancelled);
    expect(await savedRows(orgId, taskId)).toBe(0);
  });

  it("leaves a finished report alone: it still waits for its approval", async () => {
    const taskId = (await generate(alice, { year })).result!.taskId;
    const done = await untilStatus(alice, taskId, "completed");
    expect((await task("tasks/cancel", alice, taskId)).error).toBeUndefined();
    expect((await task("tasks/get", alice, taskId)).result).toEqual(done);
    expect(await engineStatus(taskId)).not.toBe("terminated");
    expect(await runOf(alice, taskId)).toMatchObject({ outcome: null, current_step: "wait for approval" });
  });
});

describe("the steps behind them", () => {
  const params = async (toYear?: number): Promise<ReportParams> => {
    const userId = alice.claims.sub as string;
    const p = { tenant: { orgId, userId, requestId: "test" }, reportId: crypto.randomUUID(), year: toYear ? firstYear : year, toYear };
    await owner(orgId, (db) => recordRun(db, orgId, { ...p, requestedBy: userId }));
    return p;
  };

  it("a step still running when its run is cancelled saves nothing", async () => {
    const p = await params();
    expect(await owner(orgId, (db) => cancelRun(db, orgId, p.tenant.userId, p.reportId, "Cancelled: test"))).toBe(true);
    await expect(saveReport(p, computeTotals(year, []), { lines: 0, pages: 1 })).rejects.toBeInstanceOf(ReportRefused);
    expect(await savedRows(orgId, p.reportId)).toBe(0);
  });

  it("a cancel after the save is too late", async () => {
    const p = await params();
    await saveReport(p, computeTotals(year, []), { lines: 0, pages: 1 });
    expect(await owner(orgId, (db) => cancelRun(db, orgId, p.tenant.userId, p.reportId, "Cancelled: test"))).toBe(false);
    expect((await runOf(alice, p.reportId))!.outcome).toBeNull();
  });

  it("measures the same size when it runs again, and waits only for more than a year", async () => {
    const [one, two] = [await params(), await params(year)];
    expect(await measureReport(two)).toEqual(await measureReport(two));
    await measureReport(one);
    expect((await runOf(alice, one.reportId))!.current_step).toBe("measure report");
    expect((await runOf(alice, two.reportId))!.current_step).toBe("wait for confirmation");
  });

  it("refuses an unreadable answer, one for another company, and silence from someone who has left", async () => {
    const p = await params(year);
    const gone = { ...defaultReportDeps(), lookupRole: async () => null };
    await expect(checkConfirmation(p, { confirmed: true })).rejects.toBeInstanceOf(ReportRefused);
    await expect(checkConfirmation(p, { tenant: { ...p.tenant, orgId: "another" }, confirmed: true })).rejects.toBeInstanceOf(ReportRefused);
    await expect(checkConfirmation(p, { tenant: p.tenant, confirmed: true }, gone)).rejects.toThrow(/no longer a member/);
    await expect(checkNoAnswer(p, gone)).rejects.toThrow(/no longer a member/);
    await expect(checkNoAnswer(p)).resolves.toBeUndefined();
  });

  it("numbers the months across the years", () => {
    const totals = computeTotals(2025, [{ lines: [{ o: 1, m: 13, p: 1, c: 1, q: 1, r: 100 }], products: {}, customers: {}, next: null }], 2026);
    expect(totals.by_month).toHaveLength(24);
    expect(totals.by_month[12]).toMatchObject({ month: "2026-01", orders: 1 });
  });
});
