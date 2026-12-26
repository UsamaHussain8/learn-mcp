import { env, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { audit, type AuditRecord } from "../src/audit/audit";
import { SCOPE } from "../src/auth/scopes";
import { withDb } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { handleDeadEventBatch, publishEvents } from "../src/events/publish";
import { handleDeadLetterBatch, handleImportBatch } from "../src/imports/consumer";
import { recordImport } from "../src/imports/store";
import { userStateFor } from "../src/state/user-state-stub";
import { limitFor } from "../src/state/rate-limit";
import { addMember, company, DARBAR, DESK, fakeMessage, type Person, saveOrder } from "./events/helpers";
import { callTool, modernRpc } from "./mcp";
import { connectToCompany, ORIGIN } from "./oauth";

// The audit log (SECURITY.md, risk 8): one record for every tool call and
// every piece of background work, and nothing in it that isn't an ID, one of
// our own words or a time.

type Row = { org_id: string; actor: string; app: string | null; action: string; result: string; request_id: string; duration_ms: number | null; at: Date };

const rowsOf = (orgId: string) =>
  withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) => (await db.query<Row>("SELECT * FROM audit_log WHERE org_id = $1 ORDER BY audit_id", [orgId])).rows);

/** The company's records once there are this many: tool calls are recorded in the background. */
async function records(orgId: string, count: number): Promise<Row[]> {
  await vi.waitFor(async () => expect((await rowsOf(orgId)).length).toBeGreaterThanOrEqual(count), { timeout: 30_000, interval: 500 });
  await new Promise((r) => setTimeout(r, 1_500)); // long enough for one too many to show up
  return rowsOf(orgId);
}

const summary = (rows: Row[]) => rows.map((r) => `${r.action} ${r.result}`).sort();
const emailOf = async (p: Person) => (await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(p.userId).first<{ email: string }>())!.email;

afterEach(() => void vi.restoreAllMocks());

describe("tool calls", () => {
  it("leave exactly one record each, however they end, with who, which app, what, when and how it ended", async () => {
    const admin = await company("Audit");
    const started = Date.now();
    const member = await company("Audit member");
    await addMember(admin.orgId, member.userId);
    const asMember = await connectToCompany(await emailOf(member), admin.orgId);
    const readOnly = await connectToCompany(await emailOf(member), admin.orgId, `${SCOPE.read} offline_access`);

    await callTool("list_orders", { limit: 1 }, 1, admin.accessToken);
    await callTool("remove_member", { email: await emailOf(member) }, 2, admin.accessToken); // asks first
    await callTool("list_orders", { limit: 9_999 }, 3, admin.accessToken); // stopped by the schema
    await modernRpc("tools/call", { name: "no_such_tool", arguments: {} }, admin.accessToken);
    await callTool("add_to_draft", { customer: "nobody@nowhere.example" }, 4, admin.accessToken); // stopped by the tool
    await callTool("invite_member", { email: "x@example.com" }, 5, asMember.accessToken); // not an admin
    const noScope = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${readOnly.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/call", params: { name: "clear_draft", arguments: {} } }),
    });
    expect(noScope.status).toBe(403);
    const limit = limitFor("write");
    await Promise.all(Array.from({ length: limit }, () => userStateFor(admin).takeSlot("write", limit)));
    await callTool("clear_draft", {}, 7, admin.accessToken);

    const rows = await records(admin.orgId, 8);
    expect(summary(rows)).toEqual(
      ["list_orders ok", "remove_member asked", "list_orders refused", "unknown_tool refused", "add_to_draft refused", "invite_member denied", "clear_draft denied", "clear_draft rate_limited"].sort(),
    );
    for (const r of rows) {
      expect(r.org_id).toBe(admin.orgId);
      expect(r.app).toBeTruthy();
      expect(r.request_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(Math.abs(r.at.getTime() - started)).toBeLessThan(10 * 60_000);
    }
    expect(rows.filter((r) => r.actor === member.userId).map((r) => `${r.action} ${r.result}`).sort()).toEqual(["clear_draft denied", "invite_member denied"]);
    expect(rows.filter((r) => r.actor === admin.userId)).toHaveLength(6);
    expect(new Set(rows.map((r) => r.request_id)).size).toBe(8);
  });

  it("never record what was sent: a planted email, name and token are in no record and no log line", async () => {
    const who = await company("Planted");
    const planted = { email: "planted.person@secret-customer.example", token: "eyJhbGciOiJFZERTQSJ9.eyJwbGFudGVkIjp0cnVlfQ.c2lnbmF0dXJl", name: "Planted Person" };
    const said: string[] = [];
    for (const how of ["log", "warn", "error", "info"] as const) vi.spyOn(console, how).mockImplementation((...a) => void said.push(a.map(String).join(" ")));
    await callTool("create_order", { customer: planted.email, lines: [{ product: planted.name, quantity: 1 }] }, 1, who.accessToken);
    await callTool("invite_member", { email: planted.email }, 2, who.accessToken);
    await callTool("clear_draft", { confirmation_token: planted.token, [planted.email]: planted.token }, 3, who.accessToken);
    await modernRpc("tools/call", { name: planted.email, arguments: { x: planted.token } }, who.accessToken);
    const rows = await records(who.orgId, 4);
    expect(rows).toHaveLength(4);
    expect(said.length).toBeGreaterThan(0);
    for (const text of [JSON.stringify(rows), said.join("\n")]) for (const secret of [...Object.values(planted), who.accessToken]) expect(text).not.toContain(secret);
  });
});

describe("the record itself", () => {
  let who: Person;
  beforeAll(async () => {
    who = await company("Keeper");
  });
  const record = (): AuditRecord => ({ orgId: who.orgId, actor: who.userId, app: null, action: "job.test", result: "ok", requestId: crypto.randomUUID() });

  it("can be added by the Worker, but never read, changed or deleted by it, or added for another company", async () => {
    await audit("HYPERDRIVE", record());
    const asWorker = (sql: string) => withTenant(env.HYPERDRIVE.connectionString, { orgId: who.orgId }, (db) => db.query(sql));
    for (const sql of ["SELECT 1 FROM audit_log", "UPDATE audit_log SET result = 'ok'", "DELETE FROM audit_log", "TRUNCATE audit_log"]) {
      await expect(asWorker(sql), sql).rejects.toThrow(/permission denied/);
    }
    const insert = "INSERT INTO audit_log (org_id, actor, action, result, request_id) VALUES ('another-company', 'a', 'job.test', 'ok', 'r')";
    await expect(asWorker(insert)).rejects.toThrow(/row-level security/);
    await expect(withDb(env.HYPERDRIVE.connectionString, (db) => db.query(insert))).rejects.toThrow(/row-level security/);
  });

  it("never breaks the call when the database can't take it: the log line is still there", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const r = record();
    await audit("HYPERDRIVE_NOT_THERE" as never, r);
    expect(log.mock.calls.flat().join()).toContain(r.requestId);
    expect(error.mock.calls.flat().join()).toContain("audit_not_saved");
  });
});

describe("background work", () => {
  it("is recorded under the person it acts for, or the service it runs as", async () => {
    const p = await company("Background");
    const importId = crypto.randomUUID();
    const tenant = { orgId: p.orgId, userId: p.userId, requestId: "the-request" };
    await withTenant(env.TEST_OWNER_DATABASE_URL, tenant, (db) => recordImport(db, p.orgId, { importId, startedBy: p.userId, rowsTotal: 2, messagesTotal: 2 }));
    const line = (n: number) => ({ tenant, importId, part: n, rows: [{ row: n + 1, values: [`A-${n}`, "2026-11-02", DARBAR, DESK, "1"] }] });
    await handleImportBatch({ messages: [fakeMessage(line(1))] });
    await handleDeadLetterBatch({ messages: [fakeMessage(line(2))] });
    await saveOrder(p);
    await publishEvents(p.orgId);
    await handleDeadEventBatch({
      messages: [fakeMessage({ kind: "deliver", tenant, eventId: crypto.randomUUID(), subscriber: p.userId, subscriptionId: "sub", webhookId: `msg_${"0".repeat(32)}` })],
    });
    const rows = await records(p.orgId, 4);
    expect(rows.map((r) => [r.actor, r.action, r.result])).toEqual([
      [p.userId, "job.import_orders", "ok"],
      ["service.import-records", "job.record_failed_lines", "ok"],
      ["service.events", "job.publish_events", "ok"],
      [p.userId, "job.deliver_event", "failed"],
    ]);
    expect(rows[0]).toMatchObject({ app: null, request_id: "the-request" });
  });
});
