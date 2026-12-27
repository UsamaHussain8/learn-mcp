import { audit } from "../audit/audit";
import { EventsExtension, type WebhookSendOutcome, type WebhookSendRequest, type WebhookSubscriptionRecord } from "@modelcontextprotocol/server/ext/events";
import { env } from "cloudflare:workers";
import { inSpan, whose } from "../spans";
import { SERVICES } from "../tenant/services";
import { forService } from "../db/for-tenant";
import type { Route } from "../db/router";
import type { QueueMessage } from "../imports/consumer";
import { userStateFor } from "../state/user-state-stub";
import { currentRole, type Role } from "../tenant/tenant";
import { routeFromSharedDatabase } from "../tenant/tier";
import { safeLogFields } from "../answers/errors";
import type { SavedEvent } from "./outbox";
import { markPublished, readEvent, readUnpublished } from "./outbox";
import { type DeliverMessage, type EventMessage, EventMessageSchema, newWebhookId, publishMessage, sendEventMessages } from "./messages";
import { WEBHOOK_TTL_MS } from "./subscriptions";
import { type Sent, sendWebhook } from "./webhook-send";

// The background half of Events: from a saved row to the subscriber.
//
//   order saved + event saved (one transaction)
//     -> "publish" message  -> read the outbox, find the subscribers
//       -> one "deliver" message for each subscriber -> one signed POST each
//
// A message can arrive more than once (Queues promises "at least once"), and
// the Worker can stop at any point, so each stage is safe to repeat:
// - publish marks an event published only after its deliveries are queued. If
//   it stops before that, it runs again and queues some of them twice.
// - deliver asks the subscriber's UserState first, which remembers what it has
//   already sent. A copy that slips through anyway carries the same eventId
//   and webhook-id, so the receiver can drop it.
//
// WHOSE AUTHORITY IS THIS?
// Publishing acts for nobody: the order was saved, and that stays true even if
// the person who saved it leaves the company a minute later. It runs as
// the events service (src/tenant/services.ts), whose database role can read and
// mark the outbox and nothing else. What needs a check is who may
// RECEIVE: each delivery re-checks, right before sending, that the subscriber
// is still an admin of the event's company.

/** Events handled per publish message. More are left for a follow-up message. */
const PUBLISH_PAGE = 50;

export type EventDeps = {
  lookupRoute: (orgId: string) => Promise<Route>;
  lookupRole: (userId: string, orgId: string) => Promise<Role | null>;
  listMembers: (orgId: string) => Promise<string[]>;
  queue: (messages: EventMessage[]) => Promise<void>;
  post: (request: WebhookSendRequest) => Promise<Sent>;
};

async function membersOf(orgId: string): Promise<string[]> {
  const { results } = await env.DB.prepare('SELECT DISTINCT "userId" FROM "member" WHERE "organizationId" = ?').bind(orgId).all<{ userId: string }>();
  return results.map((r) => r.userId);
}

export const defaultEventDeps = (): EventDeps => ({
  lookupRoute: routeFromSharedDatabase,
  lookupRole: (userId, orgId) => currentRole(env.DB, userId, orgId),
  listMembers: membersOf,
  queue: (messages) => sendEventMessages(messages),
  post: (request) => sendWebhook(request),
});

/** Queues one delivery for every subscription to every event of this company that hasn't been published. */
export async function publishEvents(orgId: string, deps: EventDeps = defaultEventDeps()): Promise<{ events: number; deliveries: number }> {
  const route = await deps.lookupRoute(orgId);
  const tenant = { orgId, database: route.database };
  const events = await forService(SERVICES.events, tenant, (db) => readUnpublished(db, orgId, PUBLISH_PAGE));
  if (events.length === 0) return { events: 0, deliveries: 0 };

  // Who to tell. Subscriptions live in each person's own object, so ask the
  // object of every CURRENT member of this company, a few at a time. Someone
  // who has left isn't in the list, so their subscriptions are never found.
  const members = await deps.listMembers(orgId);
  const deliveries: EventMessage[] = [];
  for (let i = 0; i < members.length; i += 20) {
    await Promise.all(
      members.slice(i, i + 20).map(async (userId) => {
        for (const sub of await userStateFor({ orgId, userId }).listSubscriptions()) {
          for (const event of events.filter((e) => e.name === sub.name)) {
            deliveries.push({ kind: "deliver", tenant: event.tenant, eventId: event.eventId, subscriber: userId, subscriptionId: sub.id, webhookId: newWebhookId() });
          }
        }
      }),
    );
  }

  await deps.queue(deliveries);
  // Only now, with every delivery on the queue, are they done with. Stopping
  // just before this line repeats the work; it never loses an event.
  await forService(SERVICES.events, tenant, (db) => markPublished(db, orgId, events.map((e) => e.seq)));
  await audit(route.database, { orgId, actor: SERVICES.events.id, app: null, action: "job.publish_events", result: "ok", requestId: events[0]!.tenant.requestId });
  if (events.length === PUBLISH_PAGE) await deps.queue([publishMessage(orgId, events.at(-1)!.tenant.requestId)]);
  return { events: events.length, deliveries: deliveries.length };
}

export type Delivery =
  | { kind: "delivered"; status: number }
  | { kind: "duplicate" } // already sent
  | { kind: "skipped"; reason: string } // nobody to send it to any more
  | { kind: "refused"; reason: string } // will fail the same way every time
  | { kind: "failed"; reason: string }; // may work later: retry

const reasonOf = (o: WebhookSendOutcome): string => ("error" in o ? o.error : `http_${o.status}`);

// Signs one event and POSTs it once. The SDK does the signing (Standard
// Webhooks HMAC, including the old secret while a client changes to a new one)
// and decides which answers are final. Its store holds this ONE subscription,
// so it can't send to any other.
async function postOnce(record: WebhookSubscriptionRecord, event: SavedEvent, webhookId: string, post: EventDeps["post"]): Promise<Delivery> {
  let sent: Sent | undefined;
  let mayRetry = false;
  const extension = new EventsExtension({
    webhookTtlMs: WEBHOOK_TTL_MS,
    getPrincipal: () => record.principal,
    webhookSender: async (request) => (sent = await post(request)).outcome,
    webhookStore: {
      get: async (id) => (id === record.id ? record : undefined),
      put: async () => {},
      delete: async () => false,
      async *listByName() {},
    },
    // The SDK calls this when an attempt failed in a way worth retrying. The
    // retry itself is the queue's: this same message, delivered again later.
    webhookRetryQueue: async () => {
      mayRetry = true;
    },
    onerror: () => {}, // reported below, with the IDs
  });
  const body = JSON.stringify({ eventId: event.eventId, name: event.name, timestamp: event.timestamp, data: event.data, cursor: String(event.seq) });
  // attempts: 1 is the smallest the SDK takes. The queue does the real counting.
  await extension.redeliver({ subscriptionId: record.id, createdAt: record.createdAt, webhookId, body, attempts: 1, delayMs: 0 });

  if (!sent) return { kind: "skipped", reason: "the subscription ended" };
  if (sent.blocked) return { kind: "refused", reason: sent.blocked };
  if (mayRetry) return { kind: "failed", reason: reasonOf(sent.outcome) };
  const status = "status" in sent.outcome ? sent.outcome.status : 0;
  return status >= 200 && status < 300 ? { kind: "delivered", status } : { kind: "refused", reason: reasonOf(sent.outcome) };
}

/**
 * Sends one event to one subscription, and records what left the company. A
 * failure that will be tried again is only logged; the last one is recorded by
 * the dead-letter queue.
 */
export async function deliverEvent(m: DeliverMessage, deps: EventDeps = defaultEventDeps()): Promise<Delivery> {
  const { orgId, requestId } = m.tenant;
  const route = await deps.lookupRoute(orgId);
  const sent = await deliver(m, route, deps);
  const result = sent.kind === "delivered" ? "ok" : sent.kind === "refused" ? "refused" : sent.kind === "skipped" && (sent.reason === NOT_A_MEMBER || sent.reason === NOT_AN_ADMIN) ? "denied" : null;
  if (result) await audit(route.database, { orgId, actor: m.subscriber, app: null, action: "job.deliver_event", result, requestId });
  return sent;
}

const NOT_A_MEMBER = "the subscriber is no longer a member";
const NOT_AN_ADMIN = "the subscriber is no longer an admin";

async function deliver(m: DeliverMessage, route: Route, deps: EventDeps): Promise<Delivery> {
  const { orgId } = m.tenant;
  // Read inside the event's own company: an ID from another one is not found.
  const event = await forService(SERVICES.events, { orgId, database: route.database }, (db) => readEvent(db, orgId, m.eventId));
  if (!event) return { kind: "skipped", reason: "no such event in this company" };

  // The object's name is built from the event's company and the subscriber, so
  // a subscription made in another company, even by the same person, is not here.
  const state = userStateFor({ orgId, userId: m.subscriber });
  const start = await state.beginDelivery(m.subscriptionId, m.eventId, m.webhookId);
  if (start.state === "no_subscription") return { kind: "skipped", reason: "the subscription ended" };
  if (start.state === "already_sent") return { kind: "duplicate" };

  const record = JSON.parse(start.json) as WebhookSubscriptionRecord;
  if (record.name !== event.name) return { kind: "skipped", reason: "the subscription is for another event" };
  // The last thing before the send, not when they subscribed or when this was
  // queued: they may have been removed or demoted since, and only an admin
  // may send the company's events out.
  const role = await deps.lookupRole(m.subscriber, orgId);
  if (role !== "admin") {
    await state.dropSubscriptions();
    return { kind: "skipped", reason: role === null ? NOT_A_MEMBER : NOT_AN_ADMIN };
  }
  const result = await postOnce(record, event, start.webhookId, deps.post);
  if (result.kind === "delivered") await state.finishDelivery(m.subscriptionId, m.eventId);
  return result;
}

/** Seconds before each retry: 30, 90, 240, 420. Five tries over about 13 minutes, as the Events spec suggests. */
export function eventRetryDelay(attempts: number): number {
  return [30, 90, 240, 420][Math.max(attempts, 1) - 1] ?? 420;
}

// IDs only in every log line: never a payload, an address or a secret.
const logFields = (msg: QueueMessage, m: EventMessage) => ({
  messageId: msg.id,
  attempts: msg.attempts,
  orgId: m.tenant.orgId,
  requestId: m.tenant.requestId,
  ...(m.kind === "deliver" && { eventId: m.eventId, subscriptionId: m.subscriptionId }),
});

async function handleOne(msg: QueueMessage, deps: EventDeps): Promise<void> {
  const parsed = EventMessageSchema.safeParse(msg.body);
  if (!parsed.success) {
    console.error(JSON.stringify({ step: "event message dropped", reason: "malformed message", messageId: msg.id }));
    return msg.ack();
  }
  const m = parsed.data;
  // One span for each message: whose it is, which try this is, and how it went.
  const facts = { ...whose(m.tenant), "messaging.destination.name": env.EVENTS_QUEUE, "messaging.message.id": msg.id, "stockroom.attempt": msg.attempts, "stockroom.message_kind": m.kind };
  try {
    if (m.kind === "publish") {
      const done = await inSpan("queue.message", facts, () => publishEvents(m.tenant.orgId, deps));
      if (done.events > 0) console.log(JSON.stringify({ step: "events published", runsAs: SERVICES.events.id, ...logFields(msg, m), ...done }));
      return msg.ack();
    }
    const result = await inSpan("queue.message", { ...facts, "stockroom.event_id": m.eventId }, async (add) => {
      const sent = await deliverEvent(m, deps);
      add({ "stockroom.outcome": sent.kind });
      return sent;
    });
    console.log(JSON.stringify({ step: `event ${result.kind}`, ...logFields(msg, m), ...("reason" in result && { reason: result.reason }) }));
    if (result.kind === "failed") return msg.retry({ delaySeconds: eventRetryDelay(msg.attempts) });
    msg.ack();
  } catch (err) {
    console.error(JSON.stringify({ step: "event message will retry", ...logFields(msg, m), ...safeLogFields(err) }));
    msg.retry({ delaySeconds: eventRetryDelay(msg.attempts) });
  }
}

/** The events queue. The messages of a batch run side by side, so a slow receiver delays only its own. */
export async function handleEventBatch(batch: { messages: readonly QueueMessage[] }, deps: EventDeps = defaultEventDeps()): Promise<void> {
  await Promise.all(batch.messages.map((msg) => handleOne(msg, deps)));
}

/**
 * The dead-letter queue: messages that failed every try. A dead "publish" needs
 * nothing, because the hourly catch-up tries again. A dead "deliver" means this
 * receiver was down for about 13 minutes: we stop, and log it as the alert. The
 * event itself is still in the outbox, so the client can poll for it, or
 * subscribe again with its last cursor.
 */
export async function handleDeadEventBatch(batch: { messages: readonly QueueMessage[] }, deps: Pick<EventDeps, "lookupRoute"> = defaultEventDeps()): Promise<void> {
  for (const msg of batch.messages) {
    const parsed = EventMessageSchema.safeParse(msg.body);
    console.error(JSON.stringify({ step: "event message gave up", ...(parsed.success ? { kind: parsed.data.kind, ...logFields(msg, parsed.data) } : { messageId: msg.id }) }));
    if (parsed.success && parsed.data.kind === "deliver") {
      const { tenant, subscriber } = parsed.data;
      try {
        const route = await deps.lookupRoute(tenant.orgId);
        await audit(route.database, { orgId: tenant.orgId, actor: subscriber, app: null, action: "job.deliver_event", result: "failed", requestId: tenant.requestId });
      } catch (err) {
        console.error(JSON.stringify({ event: "audit_not_saved", orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
      }
    }
    msg.ack();
  }
}

/**
 * The hourly catch-up (the cron trigger in cloudflare.config.ts). It asks for
 * every company's outbox to be looked at, one message per company, so an event
 * whose publish message was lost still goes out. It reads no business data
 * itself: each company is then handled on its own, inside its own transaction.
 */
export async function queueCatchUp(queue: EventDeps["queue"] = (m) => sendEventMessages(m)): Promise<number> {
  const { results } = await env.DB.prepare('SELECT "id" FROM "organization"').all<{ id: string }>();
  const requestId = `catch-up-${crypto.randomUUID()}`;
  await queue(results.map(({ id }) => publishMessage(id, requestId)));
  return results.length;
}
