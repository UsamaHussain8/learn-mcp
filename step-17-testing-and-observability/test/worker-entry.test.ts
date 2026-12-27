import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { withTenant } from "../src/db/tenant";
import { publishMessage } from "../src/events/messages";
import { GAVE_UP_REASON } from "../src/imports/consumer";
import type { ImportMessage } from "../src/imports/messages";
import { recordImport } from "../src/imports/store";
import worker from "../src/index";
import { SERVICES } from "../src/tenant/services";
import { company, DARBAR, DESK, outbox, type Person, saveOrder } from "./events/helpers";

// The Worker's two doors that no person knocks on: queue() and scheduled() in
// src/index.ts. The handlers behind them have their own tests. These check
// that each queue's messages reach the RIGHT handler: a mix-up would leave
// every other test passing while imports were marked failed or events lost.

let a: Person;
beforeAll(async () => {
  a = await company("Worker entry company");
});
afterEach(() => vi.restoreAllMocks());

/** Delivers one message from the named queue, as Queues does, and says what became of it. */
async function deliver(queue: string, body: unknown) {
  const batch = createMessageBatch(queue, [{ id: "m1", timestamp: new Date(), attempts: 1, body }]);
  const ctx = createExecutionContext();
  await worker.queue(batch);
  return getQueueResult(batch, ctx);
}

/** An import recorded as the tool records it, but not queued, so only this test delivers it. */
async function newImport(): Promise<ImportMessage> {
  const importId = crypto.randomUUID();
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: a.orgId }, (db) => recordImport(db, a.orgId, { importId, startedBy: a.userId, rowsTotal: 1, messagesTotal: 1 }));
  return {
    tenant: { orgId: a.orgId, userId: a.userId, requestId: crypto.randomUUID() },
    importId,
    part: 1,
    rows: [{ row: 2, values: [`R-${importId.slice(0, 8)}`, "2026-11-02", DARBAR, DESK, "1"] }],
  };
}
const linesOf = (importId: string) =>
  withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: a.orgId }, async (db) =>
    (await db.query<{ status: string; reason: string | null }>("SELECT status, reason FROM import_rows WHERE org_id = $1 AND import_id = $2", [a.orgId, importId])).rows,
  );
const published = async (eventId: string) => (await outbox(a.orgId)).find((e) => e.event_id === eventId)!.published_at !== null;
const newestEvent = async () => (await outbox(a.orgId)).at(-1)!.event_id;

describe("queue()", () => {
  it("knows four different queues", () => {
    expect(new Set([env.ORDER_IMPORTS_QUEUE, env.ORDER_IMPORTS_DLQ, env.EVENTS_QUEUE, env.EVENTS_DLQ]).size).toBe(4);
  });

  it("saves the orders of a message from the imports queue", async () => {
    const m = await newImport();
    expect((await deliver(env.ORDER_IMPORTS_QUEUE, m)).explicitAcks).toEqual(["m1"]);
    expect(await linesOf(m.importId)).toEqual([{ status: "done", reason: null }]);
  });

  it("marks the lines failed, and saves no order, for a message from the imports dead-letter queue", async () => {
    const m = await newImport();
    expect((await deliver(env.ORDER_IMPORTS_DLQ, m)).explicitAcks).toEqual(["m1"]);
    expect(await linesOf(m.importId)).toEqual([{ status: "failed", reason: GAVE_UP_REASON }]);
  });

  it("publishes a company's waiting events for a message from the events queue", async () => {
    await saveOrder(a);
    const eventId = await newestEvent();
    expect(await published(eventId)).toBe(false);
    expect((await deliver(env.EVENTS_QUEUE, publishMessage(a.orgId, "entry-test"))).explicitAcks).toEqual(["m1"]);
    expect(await published(eventId)).toBe(true);
  });

  it("only reports a message from the events dead-letter queue, and leaves the event waiting", async () => {
    await saveOrder(a);
    const eventId = await newestEvent();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await deliver(env.EVENTS_DLQ, publishMessage(a.orgId, "entry-test"))).explicitAcks).toEqual(["m1"]);
    expect(log.mock.calls.flat().join("\n")).toContain("event message gave up");
    expect(await published(eventId)).toBe(false);
  });

  it("gives back a batch from a queue it doesn't know, instead of dropping it", async () => {
    const m = await newImport();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await deliver("some-other-queue", m);
    expect(result.retryBatch.retry).toBe(true);
    expect(result.explicitAcks).toEqual([]);
    expect(result.ackAll).toBe(false);
    expect(await linesOf(m.importId)).toEqual([]);
    expect(log.mock.calls.flat().join("\n")).toContain("batch from an unknown queue");
  });
});

describe("scheduled()", () => {
  it("asks once for every company, as the events service, so a lost message is made good", async () => {
    const b = await company("Worker entry company two");
    const send = vi.spyOn(env.EVENTS, "sendBatch").mockResolvedValue(undefined as never);
    await worker.scheduled();

    const messages = send.mock.calls.flatMap(([batch]) => [...batch].map((m) => m.body as { kind: string; tenant: { orgId: string; userId: string } }));
    for (const orgId of [a.orgId, b.orgId]) expect(messages.filter((m) => m.tenant.orgId === orgId)).toHaveLength(1);
    expect(new Set(messages.map((m) => `${m.kind} ${m.tenant.userId}`))).toEqual(new Set([`publish ${SERVICES.events.id}`]));
  });
});
