import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { handleImportBatch, type QueueMessage } from "../../src/imports/consumer";
import type { ImportMessage, ImportRow } from "../../src/imports/messages";
import { recordImport } from "../../src/imports/store";
import { callTool, rpc } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";

// get_import_status (step 12) through the real /mcp endpoint. Each import is
// recorded and processed here with the consumer, never queued, so its state
// is exactly what the test made it.

const DARBAR = "info@datadarbar.example";
const DESK = "Oak Office Desk";

const ack = (body: unknown): QueueMessage => ({ id: crypto.randomUUID(), body, attempts: 1, ack() {}, retry() {} });
const row = (n: number, ...values: string[]): ImportRow => ({ row: n, values });

let admin: SignedIn;
let orgId: string;
let userId: string;

async function newImport(rows: ImportRow[], opts: { rowsTotal?: number; startedBy?: string } = {}): Promise<ImportMessage> {
  const importId = crypto.randomUUID();
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
    recordImport(db, orgId, { importId, startedBy: opts.startedBy ?? userId, rowsTotal: opts.rowsTotal ?? rows.length, messagesTotal: 1 }),
  );
  return { tenant: { orgId, userId: opts.startedBy ?? userId, requestId: crypto.randomUUID() }, importId, part: 1, rows };
}

const status = (args: Record<string, unknown>) => callTool("get_import_status", args, 1, admin.accessToken);

beforeAll(async () => {
  admin = await signUpAndConnect("Import status admin");
  orgId = admin.claims.org_id as string;
  userId = admin.claims.sub as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
});

describe("get_import_status", () => {
  it("is listed as read-only and idempotent", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, admin.accessToken);
    const tool = reply.result!.tools.find((t) => t.name === "get_import_status");
    expect(tool?.annotations).toEqual({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  it("reports a queued import as not finished, with every line pending", async () => {
    const m = await newImport([row(2, "Q-1", "2026-11-02", DARBAR, DESK, "1")]);
    const { result } = await status({ import_id: m.importId });
    expect(result.isError, result.content[0]?.text).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: "queued", finished: false, rows_total: 1, rows_done: 0, rows_failed: 0, rows_pending: 1, failed_lines: [] });
    expect(result.content[0]!.text).toContain("still running");
  });

  it("reports lines saved and lines failed with their reasons once finished", async () => {
    const m = await newImport([row(2, "S-1", "2026-11-02", DARBAR, DESK, "1"), row(3, "S-2", "2026-11-02", DARBAR, "No Such Thing", "1")]);
    await handleImportBatch({ messages: [ack(m)] });
    const { result } = await status({ import_id: m.importId });
    expect(result.structuredContent).toMatchObject({ status: "finished", finished: true, rows_done: 1, rows_failed: 1, rows_pending: 0, next_failures_after_row: null, common_reasons: [] });
    const failed = result.structuredContent!.failed_lines as { row: number; reason: string }[];
    expect(failed.map((f) => f.row)).toEqual([3]);
    expect(failed[0]!.reason).toContain("No product named");
  });

  it("shows the newest import when no import_id is given", async () => {
    const m = await newImport([row(2, "N-1", "2026-11-02", DARBAR, DESK, "1")]);
    const { result } = await status({});
    expect(result.structuredContent!.import_id).toBe(m.importId);
  });

  it("keeps many failures small: one page of lines, a cursor, and the common reasons", async () => {
    const rows = Array.from({ length: 15 }, (_, i) => row(i + 2, `F-${i}`, "2026-11-02", DARBAR, "No Such Thing", "1"));
    const m = await newImport(rows);
    await handleImportBatch({ messages: [ack(m)] });
    const first = (await status({ import_id: m.importId })).result.structuredContent!;
    expect(first.rows_failed).toBe(15);
    expect((first.failed_lines as unknown[]).length).toBe(10);
    expect(first.next_failures_after_row).toBe(11);
    // The same mistake on 15 different lines is one reason.
    expect(first.common_reasons).toEqual([{ reason: expect.stringContaining("No product named"), lines: 15 }]);
    const second = (await status({ import_id: m.importId, failures_after_row: 11 })).result.structuredContent!;
    expect((second.failed_lines as { row: number }[]).map((f) => f.row)).toEqual([12, 13, 14, 15, 16]);
    expect(second.next_failures_after_row).toBeNull();
  });

  it("explains a refused import", async () => {
    const m = await newImport([row(2, "R-1", "2026-11-02", DARBAR, DESK, "1")]);
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
      db.query("UPDATE imports SET status = 'refused', reason = 'Stopped: test.', finished_at = now() WHERE org_id = $1 AND import_id = $2", [orgId, m.importId]),
    );
    const { result } = await status({ import_id: m.importId });
    expect(result.structuredContent).toMatchObject({ status: "refused", finished: true, rows_pending: 1, reason: "Stopped: test." });
  });

  it("doesn't show a colleague's import, even in the same company", async () => {
    const theirs = await newImport([row(2, "C-1", "2026-11-02", DARBAR, DESK, "1")], { startedBy: "a-colleague" });
    const { result } = await status({ import_id: theirs.importId });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("No import");
  });

  it("answers an unknown import ID the same way, and refuses a company in the arguments", async () => {
    const unknown = await status({ import_id: crypto.randomUUID() });
    expect(unknown.result.content[0]!.text).toContain("No import");
    const smuggled = await status({ org_id: orgId });
    expect(smuggled.result.isError).toBe(true);
  });

  it("tells a user with no imports so", async () => {
    const fresh = await signUpAndConnect("No imports yet");
    const { result } = await callTool("get_import_status", {}, 1, fresh.accessToken);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toContain("haven't started any bulk imports");
  });
});
