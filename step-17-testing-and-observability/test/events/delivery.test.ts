import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { DeliverMessage } from "../../src/events/messages";
import { deliverEvent, eventRetryDelay, handleDeadEventBatch, handleEventBatch, publishEvents, queueCatchUp } from "../../src/events/publish";
import { userStateFor } from "../../src/state/user-state-stub";
import { addMember, company, demote, fakeMessage, fakeWorld, outbox, type Person, removeMember, saveOrder, SECRET, subscribe } from "./helpers";

// From the outbox to the subscriber. The queue and the internet are stand-ins
// (fakeWorld), so each test decides what arrives, how often and in what state.

const HOOK = "https://hooks.stockroom-client.com/";
let colleague: Person; // a real person to make a second member of a company

beforeAll(async () => {
  colleague = await company("Colleague");
});

const publish = (p: Person) => fakeMessage({ kind: "publish", tenant: { orgId: p.orgId, userId: "service.events", requestId: "r" } });

async function verify(post: { headers: Readonly<Record<string, string>>; body: string }): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", Uint8Array.from(atob(SECRET.slice(6)), (c) => c.charCodeAt(0)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${post.headers["webhook-id"]}.${post.headers["webhook-timestamp"]}.${post.body}`));
  return post.headers["webhook-signature"] === `v1,${btoa(String.fromCharCode(...new Uint8Array(signed)))}`;
}

describe("publishing", () => {
  it("queues one delivery per subscriber, sends each one signed, and marks the event published", async () => {
    const c = await company("Publishing company");
    await addMember(c.orgId, colleague.userId, "admin");
    await subscribe(c, `${HOOK}admin`);
    await subscribe({ orgId: c.orgId, userId: colleague.userId }, `${HOOK}colleague`);
    await subscribe(c, `${HOOK}other-event`, "sales.threshold_reached");
    const order = await saveOrder(c);

    const world = fakeWorld();
    const message = publish(c);
    await handleEventBatch({ messages: [message] }, world.deps);
    expect(message.outcome).toBe("ack");
    expect(world.queued).toHaveLength(2);
    const [event] = await outbox(c.orgId);
    expect(event!.published_at).not.toBeNull();
    // The event's own envelope travels with it, and nothing it says does.
    for (const m of world.queued) expect(m).toMatchObject({ kind: "deliver", eventId: event!.event_id, tenant: { orgId: c.orgId, userId: c.userId, requestId: "test-request" } });
    expect(JSON.stringify(world.queued)).not.toMatch(/Data Darbar|whsec_|https:/);

    const deliveries = world.queued.map((m) => fakeMessage(m));
    await handleEventBatch({ messages: deliveries }, world.deps);
    expect(deliveries.map((d) => d.outcome)).toEqual(["ack", "ack"]);
    expect(world.posts.map((p) => p.url).sort()).toEqual([`${HOOK}admin`, `${HOOK}colleague`]);
    for (const post of world.posts) {
      expect(await verify(post)).toBe(true);
      expect(JSON.parse(post.body)).toEqual({
        eventId: event!.event_id,
        name: "order.created",
        timestamp: expect.stringMatching(/Z$/),
        data: { order_id: order.order_id, order_date: "2026-11-02", customer: "Data Darbar Stores", total: order.total, currency: "PKR" },
        cursor: "1",
      });
    }
  });

  it("does nothing for a rolled-back order", async () => {
    const c = await company("Rollback company");
    await subscribe(c, HOOK);
    await saveOrder(c, { outcome: "rollback" });
    const world = fakeWorld();
    expect(await publishEvents(c.orgId, world.deps)).toEqual({ events: 0, deliveries: 0 });
    expect(world.queued).toEqual([]);
  });

  it("loses nothing when the queue fails after the commit: the event stays unpublished and the hourly catch-up sends it", async () => {
    const c = await company("Lost send company");
    await subscribe(c, HOOK);
    await saveOrder(c); // its publish message is "lost": nothing was ever queued

    const broken = fakeWorld();
    broken.deps.queue = async () => { throw new Error("queue down"); };
    const first = publish(c);
    await handleEventBatch({ messages: [first] }, broken.deps);
    expect(first).toMatchObject({ outcome: "retry", delay: 30 });
    expect((await outbox(c.orgId))[0]!.published_at).toBeNull();

    const world = fakeWorld();
    expect(await queueCatchUp(world.deps.queue)).toBeGreaterThan(0);
    const mine = world.queued.filter((m) => m.tenant.orgId === c.orgId);
    expect(mine).toEqual([{ kind: "publish", tenant: { orgId: c.orgId, userId: "service.events", requestId: expect.stringMatching(/^catch-up-/) } }]);
    world.queued.length = 0;
    await handleEventBatch({ messages: [fakeMessage(mine[0])] }, world.deps);
    expect(world.queued).toHaveLength(1);
    expect(await deliverEvent(world.queued[0] as DeliverMessage, world.deps)).toMatchObject({ kind: "delivered" });
    expect(world.posts).toHaveLength(1);
  });
});

/** One saved event and its queued delivery to one subscription of the company's admin. */
async function readyDelivery(name: string, ttlMs?: number) {
  const c = await company(name);
  await subscribe(c, HOOK, "order.created", ttlMs);
  await saveOrder(c);
  const setup = fakeWorld();
  await publishEvents(c.orgId, setup.deps);
  return { c, message: setup.queued[0] as DeliverMessage };
}

describe("delivering", () => {
  it("retries a receiver that fails, with the same webhook-id and body, then stops once it is accepted", async () => {
    const { message } = await readyDelivery("Retry company");
    let up = false;
    const world = fakeWorld(() => ({ outcome: up ? { status: 204, body: "" } : { status: 503, body: "" } }));
    const first = fakeMessage(message, 1);
    await handleEventBatch({ messages: [first] }, world.deps);
    expect(first).toMatchObject({ outcome: "retry", delay: 30 });
    up = true;
    const second = fakeMessage(message, 2);
    await handleEventBatch({ messages: [second] }, world.deps);
    expect(second.outcome).toBe("ack");
    expect(world.posts[1]!.headers["webhook-id"]).toBe(world.posts[0]!.headers["webhook-id"]);
    expect(world.posts[1]!.body).toBe(world.posts[0]!.body);

    // The queue may still hand us the message again, or publish may have queued a second one.
    expect(await deliverEvent(message, world.deps)).toEqual({ kind: "duplicate" });
    expect(await deliverEvent({ ...message, webhookId: `msg_${"0".repeat(32)}` }, world.deps)).toEqual({ kind: "duplicate" });
    expect(world.posts).toHaveLength(2);
  });

  it("doesn't let a slow receiver hold up another one", async () => {
    const slow = await readyDelivery("Slow receiver company");
    const quick = await readyDelivery("Quick receiver company");
    let release!: () => void;
    const hanging = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    const slowWorld = fakeWorld();
    slowWorld.deps.post = async () => {
      if (++calls === 1) {
        await hanging;
        return { outcome: { error: "timeout" } };
      }
      return { outcome: { status: 200, body: "" } };
    };
    const slowMessage = fakeMessage(slow.message);
    // Start the slow one alone first, so it is surely the call that hangs.
    const slowRun = handleEventBatch({ messages: [slowMessage] }, slowWorld.deps);
    while (calls === 0) await new Promise((r) => setTimeout(r, 20));
    const quickMessage = fakeMessage(quick.message);
    await handleEventBatch({ messages: [quickMessage] }, slowWorld.deps);
    expect([slowMessage.outcome, quickMessage.outcome]).toEqual(["pending", "ack"]);
    release();
    await slowRun;
    expect(slowMessage.outcome).toBe("retry");
  });

  it("doesn't retry an answer or an address that will never work", async () => {
    const gone = await readyDelivery("Gone company");
    const blocked = await readyDelivery("Blocked company");
    const messages = [fakeMessage(gone.message), fakeMessage(blocked.message)];
    await handleEventBatch({ messages: [messages[0]!] }, fakeWorld(() => ({ outcome: { status: 410, body: "" } })).deps);
    await handleEventBatch({ messages: [messages[1]!] }, fakeWorld(() => ({ outcome: { error: "connection_refused" }, blocked: "not a public address" })).deps);
    expect(messages.map((m) => m.outcome)).toEqual(["ack", "ack"]);
  });

  it("skips someone removed after the delivery was queued, and forgets their subscriptions", async () => {
    const { c, message } = await readyDelivery("Removal company");
    await removeMember(c.orgId, c.userId);
    const world = fakeWorld();
    expect(await deliverEvent(message, world.deps)).toEqual({ kind: "skipped", reason: "the subscriber is no longer a member" });
    expect(world.posts).toEqual([]);
    expect(await userStateFor(c).listSubscriptions()).toEqual([]);
  });

  it("sends nothing to someone who is no longer an admin, and forgets their subscriptions", async () => {
    const { c, message } = await readyDelivery("Demotion company");
    await demote(c.orgId, c.userId);
    const world = fakeWorld();
    expect(await deliverEvent(message, world.deps)).toEqual({ kind: "skipped", reason: "the subscriber is no longer an admin" });
    expect(world.posts).toEqual([]);
    expect(await userStateFor(c).listSubscriptions()).toEqual([]);
  });

  it("sends nothing to someone removed while the delivery was being prepared", async () => {
    const { c, message } = await readyDelivery("Mid-delivery removal company");
    const world = fakeWorld();
    const lookupRole = world.deps.lookupRole;
    // Removed after the worker has picked the message up, just before the check that comes last.
    world.deps.lookupRole = async (userId, orgId) => {
      await removeMember(c.orgId, c.userId);
      return lookupRole(userId, orgId);
    };
    expect(await deliverEvent(message, world.deps)).toEqual({ kind: "skipped", reason: "the subscriber is no longer a member" });
    expect(world.posts).toEqual([]);
  });

  it("skips a subscription that has expired or was ended", async () => {
    const { message } = await readyDelivery("Expiry company", 1);
    // With a lifetime of 1 ms it had expired before publishing, so nothing was queued at all.
    expect(message).toBeUndefined();
    const ended = await readyDelivery("Ended company");
    await userStateFor(ended.c).deleteSubscription(ended.message.subscriptionId);
    const world = fakeWorld();
    expect(await deliverEvent(ended.message, world.deps)).toMatchObject({ kind: "skipped" });
    expect(world.posts).toEqual([]);
  });
});

describe("two companies", () => {
  it("never tells company B, or the same person's subscription in B, about company A's event", async () => {
    const a = await company("Isolation A");
    const b = await company("Isolation B");
    // One person in both companies, subscribed only in B.
    await addMember(a.orgId, b.userId);
    const inB = await subscribe(b, `${HOOK}b`);
    await saveOrder(a);
    const world = fakeWorld();
    expect(await publishEvents(a.orgId, world.deps)).toEqual({ events: 1, deliveries: 0 });

    const [event] = await outbox(a.orgId);
    const forged = { kind: "deliver" as const, eventId: event!.event_id, subscriber: b.userId, subscriptionId: inB, webhookId: `msg_${"1".repeat(32)}` };
    // A's event with B's subscription: under A's company there is no such subscription, and under B's no such event.
    expect(await deliverEvent({ ...forged, tenant: { orgId: a.orgId, userId: a.userId, requestId: "r" } }, world.deps)).toMatchObject({ kind: "skipped" });
    expect(await deliverEvent({ ...forged, tenant: { orgId: b.orgId, userId: b.userId, requestId: "r" } }, world.deps)).toMatchObject({ kind: "skipped" });
    expect(world.posts).toEqual([]);
  });
});

describe("messages", () => {
  it("drops a malformed one, and one without a proper envelope", async () => {
    const bad = [fakeMessage("nonsense"), fakeMessage({ kind: "publish" }), fakeMessage({ kind: "publish", tenant: { orgId: "a:b", userId: "service.events", requestId: "r" } }),
      // Publishing is the service's job: a message that claims a person is doing it isn't one of ours.
      fakeMessage({ kind: "publish", tenant: { orgId: "a", userId: "u", requestId: "r" } })];
    await handleEventBatch({ messages: bad }, fakeWorld().deps);
    expect(bad.map((m) => m.outcome)).toEqual(["ack", "ack", "ack", "ack"]);
  });

  it("waits longer before each retry, and a dead message is logged and let go", async () => {
    expect([1, 2, 3, 4].map(eventRetryDelay)).toEqual([30, 90, 240, 420]);
    const dead = fakeMessage({ kind: "publish", tenant: { orgId: "o", userId: "u", requestId: "r" } }, 5);
    await handleDeadEventBatch({ messages: [dead] });
    expect(dead.outcome).toBe("ack");
  });

  it("uses this step's own queues", () => {
    expect([env.EVENTS_QUEUE, env.EVENTS_DLQ]).toEqual(["learn-mcp-step-17-events", "learn-mcp-step-17-events-dlq"]);
  });
});
