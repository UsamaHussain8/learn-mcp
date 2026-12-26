import { env, introspectWorkflowInstance } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { APPROVAL_EVENT, ReportParamsSchema } from "../../src/reports/params";
import { recordRun } from "../../src/reports/store";
import { callConfirmed, callTool, rpc, type ToolResult } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// start_sales_report and get_report_status (step 13) through the real /mcp
// endpoint, with the generate_sales_report Workflow really running in the
// local Workers runtime.

const owner = <T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

let alice: SignedIn;
let orgId: string;
let year: number;
let outsider: SignedIn;

const start = (who: SignedIn, args: Record<string, unknown>) => callTool("start_sales_report", args, 1, who.accessToken);
const status = (who: SignedIn, args: Record<string, unknown>) => callTool("get_report_status", args, 1, who.accessToken);

const approve = (who: SignedIn, args: Record<string, unknown>) => callConfirmed("approve_report", args, 1, who.accessToken);

/** Asks get_report_status until the run has finished (or, with "approval", is waiting for one), as a client would. */
async function untilFinished(who: SignedIn, reportId: string, until: "finished" | "approval" = "finished"): Promise<ToolResult> {
  for (let i = 0; i < 80; i++) {
    const { result } = await status(who, { report_id: reportId });
    if (result.structuredContent?.finished) return result;
    if (until === "approval" && result.structuredContent?.awaiting_approval) return result;
    await new Promise((r) => setTimeout(r, 750));
  }
  throw new Error(`Report ${reportId} didn't finish in time`);
}

beforeAll(async () => {
  alice = await signUpAndConnect("Report tools owner");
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
  outsider = await signUpAndConnect("Report tools outsider");
});

describe("the report tools", () => {
  it("are listed with the right annotations", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, alice.accessToken);
    const find = (name: string) => reply.result!.tools.find((t) => t.name === name)?.annotations;
    expect(find("start_sales_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
    expect(find("get_report_status")).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(find("approve_report")).toEqual({ readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("start a run that returns at once, wait for approval, and publish once an admin approves", async () => {
    const { result } = await start(alice, { year });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    const reportId = result.structuredContent!.report_id as string;
    expect(result.structuredContent).toMatchObject({ year, status: "started" });

    const waiting = await untilFinished(alice, reportId, "approval");
    expect(waiting.structuredContent, waiting.content[0]?.text).toMatchObject({
      report_id: reportId,
      finished: false,
      awaiting_approval: true,
      outcome: null,
      current_step: "wait for approval",
    });
    expect(waiting.content[0]!.text).toContain("waiting for a company admin");

    // alice made the company, so she is its admin. Before she publishes it she
    // is shown who asked for the report and its numbers, straight from the orders.
    const asked = (await callTool("approve_report", { report_id: reportId }, 1, alice.accessToken)).result.structuredContent!;
    const { n } = await owner(orgId, async (db) =>
      (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2", [orgId, year])).rows[0]!,
    );
    const { summary } = asked.confirmation as { summary: string };
    expect(summary).toContain("asked for by you");
    expect(summary).toMatch(new RegExp(`: ${n} orders, \\d+ units, revenue PKR [\\d.]+\\. A published report`));
    const approved = await approve(alice, { report_id: reportId });
    expect(approved.result.isError, approved.result.content[0]?.text).toBeFalsy();
    const done = await untilFinished(alice, reportId);
    expect(done.structuredContent, done.content[0]?.text).toMatchObject({ report_id: reportId, status: "complete", outcome: "published", error: null, current_step: "publish report" });
    expect((done.structuredContent!.summary as { published_at: string | null }).published_at).not.toBeNull();
    const expected = await owner(orgId, async (db) =>
      (
        await db.query<{ orders: number }>(
          "SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2",
          [orgId, year],
        )
      ).rows[0]!,
    );
    expect((done.structuredContent!.summary as { orders: number }).orders).toBe(expected.orders);
    expect(done.content[0]!.text).toContain("is published");

    // A second approval: the run has ended, so there is nothing to approve.
    const again = await approve(alice, { report_id: reportId });
    expect(again.result.isError).toBe(true);
    expect(again.result.content[0]!.text).toContain("already ended");
  });

  it("shows a person only their own runs: not another company's, not a colleague's", async () => {
    const { result } = await start(alice, { year });
    const reportId = result.structuredContent!.report_id as string;

    const fromOutside = await status(outsider, { report_id: reportId });
    expect(fromOutside.result.isError).toBe(true);
    expect(fromOutside.result.content[0]!.text).toContain("No report");

    // A colleague's run in the same company: same company, different person.
    const colleagues = crypto.randomUUID();
    await owner(orgId, (db) => recordRun(db, orgId, { reportId: colleagues, requestedBy: "a-colleague", year }));
    const fromColleague = await status(alice, { report_id: colleagues });
    expect(fromColleague.result.isError).toBe(true);
    expect(fromColleague.result.content[0]!.text).toContain("No report");

    // An admin of another company can't approve it either.
    await untilFinished(alice, reportId, "approval");
    const outsideApproval = await approve(outsider, { report_id: reportId });
    expect(outsideApproval.result.isError).toBe(true);
    expect(outsideApproval.result.content[0]!.text).toContain("No report");
    await approve(alice, { report_id: reportId });
    await untilFinished(alice, reportId);
  });

  it("ends the run as refused when the approver isn't an admin when it publishes", async () => {
    const { result } = await start(alice, { year });
    const reportId = result.structuredContent!.report_id as string;
    await untilFinished(alice, reportId, "approval");
    // An approval from someone who isn't in the company at all, sent straight
    // to the run as a forged or stale event would be: the run's own re-check
    // in the database must refuse it, whatever the tool checked.
    const instance = await env.SALES_REPORTS.get(reportId);
    await instance.sendEvent({ type: APPROVAL_EVENT, payload: { approverId: "not-a-member", requestId: "test" } });
    const done = await untilFinished(alice, reportId);
    expect(done.structuredContent, done.content[0]?.text).toMatchObject({ status: "complete", outcome: "refused" });
    expect(done.structuredContent!.error).toContain("no longer a member");
    expect((done.structuredContent!.summary as { published_at: string | null }).published_at).toBeNull();
  });

  it("ends the run as expired when nobody approves it in time", async () => {
    const reportId = crypto.randomUUID();
    const userId = alice.claims.sub as string;
    await owner(orgId, (db) => recordRun(db, orgId, { reportId, requestedBy: userId, year }));
    const params = ReportParamsSchema.parse({ tenant: { orgId, userId, requestId: crypto.randomUUID() }, reportId, year });
    // The test runtime's Workflow introspection: make the 7-day wait time
    // out at once, instead of waiting a week.
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      await m.forceEventTimeout({ name: "wait for approval" });
    });
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    expect(await instance.getOutput()).toMatchObject({ outcome: "expired", published_at: null });

    const { result } = await status(alice, { report_id: reportId });
    expect(result.structuredContent).toMatchObject({ status: "complete", finished: true, outcome: "expired" });
    expect(result.structuredContent!.error).toContain("Expired:");
  });

  it("retries a failed step, and the run still finishes with the right totals", async () => {
    const reportId = crypto.randomUUID();
    const userId = alice.claims.sub as string;
    await owner(orgId, (db) => recordRun(db, orgId, { reportId, requestedBy: userId, year }));
    const params = ReportParamsSchema.parse({ tenant: { orgId, userId, requestId: crypto.randomUUID() }, reportId, year });
    await using instance = await introspectWorkflowInstance(env.SALES_REPORTS, reportId);
    await instance.modify(async (m) => {
      // The first page read fails twice, as if Neon dropped the connection,
      // then works on its third try. No 10 s and 20 s waits in a test.
      await m.mockStepError({ name: "read orders page 1" }, new Error("connection terminated unexpectedly"), 2);
      await m.disableRetryDelays();
      await m.mockEvent({ type: APPROVAL_EVENT, payload: { approverId: userId, requestId: "test" } });
    });
    await env.SALES_REPORTS.create({ id: reportId, params });
    await instance.waitForStatus("complete");
    const output = (await instance.getOutput()) as { outcome: string; orders: number };
    expect(output.outcome).toBe("published");
    const expected = await owner(orgId, async (db) =>
      (
        await db.query<{ orders: number }>(
          "SELECT count(*)::int AS orders FROM orders WHERE org_id = $1 AND extract(year FROM order_date) = $2",
          [orgId, year],
        )
      ).rows[0]!,
    );
    // Retried, not doubled: the page's lines were counted once.
    expect(output.orders).toBe(expected.orders);
  });

  it("refuses a year that hasn't started, and says when there is nothing to show", async () => {
    const future = await start(alice, { year: new Date().getUTCFullYear() + 1 });
    expect(future.result.isError).toBe(true);
    const nothing = await status(outsider, {});
    expect(nothing.result.isError).toBe(true);
    expect(nothing.result.content[0]!.text).toContain("haven't started");
  });
});
