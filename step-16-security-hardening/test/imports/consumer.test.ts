import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import {
  type ConsumerDeps,
  GAVE_UP_REASON,
  handleDeadLetterBatch,
  handleImportBatch,
  planOrders,
  type QueueMessage,
  retryDelay,
} from "../../src/imports/consumer";
import type { ImportMessage, ImportRow } from "../../src/imports/messages";
import { recordImport } from "../../src/imports/store";
import { currentRole } from "../../src/tenant/tenant";
import { routeFromSharedDatabase } from "../../src/tenant/tier";
import { type SignedIn, signUpAndConnect } from "../oauth";

// The step 12 queue consumers, called directly with messages made here, so
// each test controls exactly what is delivered and how often. (The Worker's
// real consumer also runs during the tests, for the imports the tool tests
// queue; these tests use import IDs that were never put on the queue.)

const DARBAR = "info@datadarbar.example";
const DESK = "Oak Office Desk";
const CHAIR = "Ergonomic Mesh Chair";

/** A fake Queues message that remembers whether it was acked or retried. */
type FakeMessage = QueueMessage & { outcome: "pending" | "ack" | "retry"; delay?: number };

function fake(body: unknown, attempts = 1): FakeMessage {
  const m: FakeMessage = {
    id: crypto.randomUUID(),
    body,
    attempts,
    outcome: "pending",
    ack() {
      m.outcome = "ack";
    },
    retry(options?: QueueRetryOptions) {
      m.outcome = "retry";
      m.delay = options?.delaySeconds;
    },
  };
  return m;
}

const row = (n: number, ...values: string[]): ImportRow => ({ row: n, values });

type ImportState = { status: string; rows_done: number; rows_failed: number; reason: string | null };
type LineState = { row: number; status: string; order_id: number | null; reason: string | null };

const owner = <T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

async function importState(orgId: string, importId: string): Promise<ImportState | undefined> {
  return owner(orgId, async (db) =>
    (await db.query<ImportState>("SELECT status, rows_done, rows_failed, reason FROM imports WHERE org_id = $1 AND import_id = $2", [orgId, importId])).rows[0],
  );
}

async function lines(orgId: string, importId: string): Promise<LineState[]> {
  return owner(orgId, async (db) =>
    (await db.query<LineState>("SELECT row, status, order_id, reason FROM import_rows WHERE org_id = $1 AND import_id = $2 ORDER BY row", [orgId, importId])).rows,
  );
}

async function orderCount(orgId: string): Promise<number> {
  return owner(orgId, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
}

/** Records an import as the tool would, without queueing it, and returns a message for it. */
async function newImport(who: SignedIn, rows: ImportRow[], rowsTotal = rows.length): Promise<ImportMessage> {
  const orgId = who.claims.org_id as string;
  const userId = who.claims.sub as string;
  const importId = crypto.randomUUID();
  await owner(orgId, (db) => recordImport(db, orgId, { importId, startedBy: userId, rowsTotal, messagesTotal: 1 }));
  return { tenant: { orgId, userId, requestId: crypto.randomUUID() }, importId, part: 1, rows };
}

async function companyWithData(name: string): Promise<SignedIn> {
  const who = await signUpAndConnect(name);
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, who.claims.org_id as string));
  return who;
}

let admin: SignedIn;
let orgId: string;

beforeAll(async () => {
  admin = await companyWithData("Consumer admin");
  orgId = admin.claims.org_id as string;
});

describe("planOrders", () => {
  const today = "2026-12-01";

  it("groups lines by order_ref, case-insensitively", () => {
    const { orders, failed } = planOrders(
      [row(2, "A-1", "2026-11-02", DARBAR, DESK, "2"), row(3, "a-1", "2026-11-02", DARBAR, CHAIR, "1"), row(4, "B-1", "2026-11-03", DARBAR, DESK, "5")],
      today,
    );
    expect(failed).toEqual([]);
    expect(orders.map((o) => [o.ref, o.rows])).toEqual([["A-1", [2, 3]], ["B-1", [4]]]);
  });

  it("fails every line of an order when one line is wrong, so no order is half saved", () => {
    const { orders, failed } = planOrders([row(2, "A-1", "2026-11-02", DARBAR, DESK, "2"), row(3, "A-1", "2026-11-02", DARBAR, CHAIR, "0")], today);
    expect(orders).toEqual([]);
    expect(failed.map((f) => f.row)).toEqual([2, 3]);
    expect(failed[0]!.reason).toContain("quantity");
  });

  it.each([
    ["a bad date", row(2, "A", "2026-02-30", DARBAR, DESK, "1"), "order_date"],
    ["a future date", row(2, "A", "2026-12-25", DARBAR, DESK, "1"), "future"],
    ["a missing column", row(2, "A", "2026-11-02", DARBAR, DESK), "needs 5"],
    ["no order_ref", row(2, "", "2026-11-02", DARBAR, DESK, "1"), "no order_ref"],
    ["a fractional quantity", row(2, "A", "2026-11-02", DARBAR, DESK, "1.5"), "whole number"],
  ])("fails a line with %s", (_what, r, words) => {
    const { orders, failed } = planOrders([r], today);
    expect(orders).toEqual([]);
    expect(failed[0]!.reason).toContain(words);
  });

  it("holds a file to the same limits as the order tools", () => {
    const bad = {
      "a quantity over 10,000": ["A", "2026-11-02", DARBAR, DESK, "10001"],
      "a long reference": ["A".repeat(65), "2026-11-02", DARBAR, DESK, "1"],
      "a long customer": ["A", "2026-11-02", "c".repeat(255), DESK, "1"],
      "a long product": ["A", "2026-11-02", DARBAR, "p".repeat(101), "1"],
      "a line break in a name": ["A", "2026-11-02", "Data\nDarbar", DESK, "1"],
      "a NUL in the reference": ["A\u0000", "2026-11-02", DARBAR, DESK, "1"],
      "an invisible character": ["A", "2026-11-02", DARBAR, "Oak\u200B Office Desk", "1"],
    };
    for (const [what, values] of Object.entries(bad)) {
      const { orders, failed } = planOrders([row(2, ...values)], today);
      expect(orders, what).toEqual([]);
      expect(failed, what).toHaveLength(1);
      // Whatever the file said, the saved reason is one clean line.
      expect(failed[0]!.reason, what).toMatch(/^[^\u0000-\u001F]+$/);
    }
    expect(planOrders([row(2, "A".repeat(64), "2026-11-02", DARBAR, DESK, "10000")], today).orders).toHaveLength(1);
  });

  it("fails an order whose lines disagree on the customer or list a product twice", () => {
    const mixed = planOrders([row(2, "A", "2026-11-02", DARBAR, DESK, "1"), row(3, "A", "2026-11-02", "someone@else.example", CHAIR, "1")], today);
    expect(mixed.failed[0]!.reason).toContain("same order_date and customer");
    const twice = planOrders([row(2, "A", "2026-11-02", DARBAR, DESK, "1"), row(3, "A", "2026-11-02", DARBAR, DESK.toUpperCase(), "1")], today);
    expect(twice.failed[0]!.reason).toContain("same product on two lines");
  });
});

describe("retryDelay", () => {
  it("backs off from 30 seconds and stops at 5 minutes", () => {
    expect([1, 2, 3, 4, 5, 9].map(retryDelay)).toEqual([30, 60, 120, 240, 300, 300]);
  });
});

describe("the import queue consumer", () => {
  it("saves good orders, records bad lines with a reason, and finishes the import", async () => {
    const before = await orderCount(orgId);
    const m = await newImport(admin, [
      row(2, "IMP-1", "2026-11-02", DARBAR, DESK, "2"),
      row(3, "IMP-1", "2026-11-02", DARBAR, CHAIR, "4"),
      row(4, "IMP-2", "2026-11-03", "nobody@nowhere.example", DESK, "1"),
    ]);
    const msg = fake(m);
    await handleImportBatch({ messages: [msg] });
    expect(msg.outcome).toBe("ack");
    expect(await orderCount(orgId)).toBe(before + 1);
    const recorded = await lines(orgId, m.importId);
    expect(recorded.map((l) => [l.row, l.status])).toEqual([[2, "done"], [3, "done"], [4, "failed"]]);
    expect(recorded[0]!.order_id).toBe(recorded[1]!.order_id);
    expect(recorded[2]!.reason).toContain("No customer");
    expect(await importState(orgId, m.importId)).toMatchObject({ status: "finished", rows_done: 2, rows_failed: 1 });
  });

  it("never saves an order twice when the same message is delivered again", async () => {
    const m = await newImport(admin, [row(2, "DUP-1", "2026-11-04", DARBAR, DESK, "1")]);
    const before = await orderCount(orgId);
    await handleImportBatch({ messages: [fake(m)] });
    // At-least-once delivery: the same message, again, then twice at once.
    await handleImportBatch({ messages: [fake(m, 2)] });
    await Promise.all([handleImportBatch({ messages: [fake(m, 3)] }), handleImportBatch({ messages: [fake(m, 3)] })]);
    expect(await orderCount(orgId)).toBe(before + 1);
    expect((await lines(orgId, m.importId)).length).toBe(1);
    expect(await importState(orgId, m.importId)).toMatchObject({ status: "finished", rows_done: 1, rows_failed: 0 });
  });

  it("keeps the import running until every message is in", async () => {
    const m = await newImport(admin, [row(2, "PART-1", "2026-11-05", DARBAR, DESK, "1")], 2);
    await handleImportBatch({ messages: [fake(m)] });
    expect(await importState(orgId, m.importId)).toMatchObject({ status: "running", rows_done: 1, rows_failed: 0 });
  });

  it("refuses the import, with a reason, when the person who started it was demoted", async () => {
    const demoted = await companyWithData("Consumer demoted admin");
    const org = demoted.claims.org_id as string;
    const m = await newImport(demoted, [row(2, "DEM-1", "2026-11-02", DARBAR, DESK, "1")]);
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind("member", demoted.claims.sub, org).run();
    const before = await orderCount(org);
    const msg = fake(m);
    await handleImportBatch({ messages: [msg] });
    expect(msg.outcome).toBe("ack");
    expect(await orderCount(org)).toBe(before);
    const state = await importState(org, m.importId);
    expect(state).toMatchObject({ status: "refused", rows_done: 0, rows_failed: 0 });
    expect(state!.reason).toContain("no longer a company admin");
    // Its later messages are skipped, even if the person is made admin again.
    await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "userId" = ? AND "organizationId" = ?').bind("admin", demoted.claims.sub, org).run();
    await handleImportBatch({ messages: [fake(m, 2)] });
    expect(await orderCount(org)).toBe(before);
  });

  it("refuses the import when the person who started it was removed from the company", async () => {
    const removed = await companyWithData("Consumer removed admin");
    const org = removed.claims.org_id as string;
    const m = await newImport(removed, [row(2, "REM-1", "2026-11-02", DARBAR, DESK, "1")]);
    await env.DB.prepare('DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(removed.claims.sub, org).run();
    await handleImportBatch({ messages: [fake(m)] });
    const state = await importState(org, m.importId);
    expect(state?.status).toBe("refused");
    expect(state!.reason).toContain("no longer a member");
  });

  // Demoted or removed while a message is being saved: the first check passes,
  // and the right is gone by the second one, just before COMMIT.
  it.each([
    ["demoted", 'UPDATE "member" SET "role" = \'member\' WHERE "userId" = ? AND "organizationId" = ?', "no longer a company admin"],
    ["removed", 'DELETE FROM "member" WHERE "userId" = ? AND "organizationId" = ?', "no longer a member"],
  ])("saves none of a message when the person is %s in the middle of it", async (what, sql, reason) => {
    const who = await companyWithData(`Consumer ${what} mid-run`);
    const org = who.claims.org_id as string;
    const m = await newImport(who, [row(2, "MID-1", "2026-11-02", DARBAR, DESK, "1"), row(3, "MID-2", "2026-11-02", DARBAR, CHAIR, "1")]);
    const before = await orderCount(org);
    let checks = 0;
    const deps: ConsumerDeps = {
      lookupRoute: routeFromSharedDatabase,
      lookupRole: async (userId, orgId) => {
        if (++checks === 2) await env.DB.prepare(sql).bind(userId, orgId).run();
        return currentRole(env.DB, userId, orgId);
      },
    };
    const msg = fake(m);
    await handleImportBatch({ messages: [msg] }, deps);
    expect(checks).toBe(2);
    expect(msg.outcome).toBe("ack");
    expect(await orderCount(org)).toBe(before);
    expect(await lines(org, m.importId)).toEqual([]);
    const state = await importState(org, m.importId);
    expect(state).toMatchObject({ status: "refused", rows_done: 0, rows_failed: 0 });
    expect(state!.reason).toContain(reason);
  });

  it("drops a message naming another company's import, and writes nothing anywhere", async () => {
    const other = await companyWithData("Consumer other company");
    const otherOrg = other.claims.org_id as string;
    const theirs = await newImport(other, [row(2, "X-1", "2026-11-02", DARBAR, DESK, "1")]);
    // A message for the victim's import ID, but in the attacker's envelope.
    const forged = { ...theirs, tenant: { ...theirs.tenant, orgId, userId: admin.claims.sub as string } };
    const [mine, victims] = [await orderCount(orgId), await orderCount(otherOrg)];
    const msg = fake(forged);
    await handleImportBatch({ messages: [msg] });
    expect(msg.outcome).toBe("ack");
    expect([await orderCount(orgId), await orderCount(otherOrg)]).toEqual([mine, victims]);
    expect(await lines(otherOrg, theirs.importId)).toEqual([]);
    expect((await importState(otherOrg, theirs.importId))?.status).toBe("queued");
  });

  it("drops a malformed message without retrying it", async () => {
    const msg = fake({ importId: "not-a-uuid", rows: [] });
    await handleImportBatch({ messages: [msg] });
    expect(msg.outcome).toBe("ack");
  });

  it("retries, and saves nothing, when the database can't be reached", async () => {
    const m = await newImport(admin, [row(2, "DOWN-1", "2026-11-02", DARBAR, DESK, "1")]);
    const before = await orderCount(orgId);
    const msg = fake(m, 2);
    await handleImportBatch(
      { messages: [msg] },
      {
        lookupRoute: async () => {
          throw new Error("connect ECONNREFUSED");
        },
        lookupRole: async () => "admin",
      },
    );
    expect(msg.outcome).toBe("retry");
    expect(msg.delay).toBe(60);
    expect(await orderCount(orgId)).toBe(before);
    expect(await lines(orgId, m.importId)).toEqual([]);
  });
});

describe("the dead-letter queue consumer", () => {
  it("marks a dead message's lines failed and finishes the import", async () => {
    const m = await newImport(admin, [row(2, "DLQ-1", "2026-11-02", DARBAR, DESK, "1"), row(3, "DLQ-1", "2026-11-02", DARBAR, CHAIR, "1")]);
    const before = await orderCount(orgId);
    const msg = fake(m, 4);
    await handleDeadLetterBatch({ messages: [msg] });
    expect(msg.outcome).toBe("ack");
    expect(await orderCount(orgId)).toBe(before);
    expect((await lines(orgId, m.importId)).map((l) => [l.row, l.status, l.reason])).toEqual([
      [2, "failed", GAVE_UP_REASON],
      [3, "failed", GAVE_UP_REASON],
    ]);
    expect(await importState(orgId, m.importId)).toMatchObject({ status: "finished", rows_done: 0, rows_failed: 2 });
  });

  it("leaves lines that were already recorded as they were", async () => {
    const m = await newImport(admin, [row(2, "DLQ-2", "2026-11-02", DARBAR, DESK, "1")]);
    await handleImportBatch({ messages: [fake(m)] });
    await handleDeadLetterBatch({ messages: [fake(m, 4)] });
    expect((await lines(orgId, m.importId)).map((l) => l.status)).toEqual(["done"]);
    expect(await importState(orgId, m.importId)).toMatchObject({ status: "finished", rows_done: 1, rows_failed: 0 });
  });
});
