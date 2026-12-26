import { EventsError, EventsExtension, type WebhookSubscriptionRecord, type WebhookSubscriptionStore } from "@modelcontextprotocol/server/ext/events";
import { forTenant } from "../db/for-tenant";
import { MAX_SUBSCRIPTIONS } from "../state/user-state";
import { userStateFor } from "../state/user-state-stub";
import { checkWriteLimit } from "../state/rate-limit";
import { tenantEnvelope, tenantObjectName } from "../tenant/names";
import { safeLogFields } from "../safe-log";
import type { Tenant } from "../tenant/tenant";
import { EVENTS, type EventName } from "./definitions";
import { newWebhookId, sendEventMessages } from "./messages";
import { readEventsAfter } from "./outbox";
import { sendWebhook } from "./webhook-send";

// The client's side of Events: answers events/list, events/poll,
// events/subscribe and events/unsubscribe for one request's user. The SDK's
// EventsExtension speaks the protocol; this says where events come from (the
// company's outbox) and where subscriptions live (the user's own UserState).
//
// - Poll: the client asks "anything after cursor 41?" whenever it likes.
// - Webhook: the client leaves an https address, and the queue consumer
//   (publish.ts) POSTs each event there. Nothing is delivered from here.
// - Push (one long open connection) is off: a Worker would have to hold each
//   connection open and keep asking Neon. Change `push` below to turn it on.

/** A webhook subscription lasts this long unless the client renews it, so a forgotten one ends by itself. */
export const WEBHOOK_TTL_MS = 24 * 60 * 60 * 1000;
/** How soon a polling client should ask again. Not sooner: each poll wakes the company's database. */
const NEXT_POLL_MS = 60_000;
const MAX_PAGE = 100;

// The user's own subscriptions, in their UserState Durable Object. The object
// is chosen from the verified tenant, so nobody can reach another person's.
function subscriptionStore(tenant: Tenant): WebhookSubscriptionStore {
  const state = userStateFor(tenant);
  return {
    async get(id) {
      const json = await state.getSubscription(id);
      return json === null ? undefined : (JSON.parse(json) as WebhookSubscriptionRecord);
    },
    async put(record) {
      const saved = await state.putSubscription({ id: record.id, name: record.name, createdAt: record.createdAt, expiresAt: record.expiresAt, json: JSON.stringify(record) });
      if (!saved) {
        throw new EventsError("resourceExhausted", `You already have ${MAX_SUBSCRIPTIONS} event subscriptions. End one first.`, {
          limit: "subscriptions",
          max: MAX_SUBSCRIPTIONS,
        });
      }
    },
    delete: (id) => state.deleteSubscription(id),
    // Only the SDK's own fan-out uses this. Ours is publish.ts, so there is nothing to list.
    async *listByName() {},
  };
}

export function eventsFor(tenant: Tenant): EventsExtension {
  const extension = new EventsExtension({
    webhookTtlMs: WEBHOOK_TTL_MS,
    // Used only for the handshake: before an address may receive events, it
    // must echo a random challenge, which proves its owner wants them.
    webhookSender: async (request) => (await sendWebhook(request)).outcome,
    webhookStore: subscriptionStore(tenant),
    getPrincipal: async (ctx) => {
      // Subscribing makes this server call an address the client chose, so it
      // counts against the same per-user limit as the tools that write.
      if (ctx.mcpReq.method === "events/subscribe" && (await checkWriteLimit(tenant, "events/subscribe"))) {
        throw new EventsError("resourceExhausted", "Too many changes in the last minute. Wait a minute and subscribe again.", { limit: "rate" });
      }
      // A subscription sends the company's data out for as long as it lasts, so
      // only an admin may start one (SECURITY.md, risk 7). Polling stays open to
      // every member: its answer goes to the person who asked. The role is
      // checked again before every delivery (publish.ts).
      if (ctx.mcpReq.method === "events/subscribe" && tenant.role !== "admin") {
        throw new EventsError("forbidden", "Only company admins can have events sent to a web address. Use events/poll or list_recent_events, or ask an admin.");
      }
      return tenantObjectName(tenant);
    },
    // This server object lives for one request, so its own timers never run. The queue does that work.
    checkIntervalMs: WEBHOOK_TTL_MS,
    onerror: (err) => console.error(JSON.stringify({ event: "events_extension_error", orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) })),
  });

  for (const name of Object.keys(EVENTS) as EventName[]) {
    extension.registerEvent(name, {
      description: EVENTS[name].description,
      payloadSchema: EVENTS[name].payload,
      delivery: { push: false },
      async check(ctx, _args, cursor) {
        const limit = Math.min(ctx.maxEvents ?? MAX_PAGE, MAX_PAGE);
        const page = await forTenant(tenant, (db) => readEventsAfter(db, tenant.orgId, name, cursor, limit));
        if (ctx.mode === "webhook" && page.events.length > 0) {
          // A client that was away subscribes again "from cursor 41". What it
          // missed goes through the queue like every other delivery. The short
          // delay lets the SDK save the subscription first.
          await sendEventMessages(
            page.events.map((e) => ({
              kind: "deliver" as const,
              tenant: tenantEnvelope(tenant),
              eventId: e.eventId,
              subscriber: tenant.userId,
              subscriptionId: ctx.subscriptionId,
              webhookId: newWebhookId(),
            })),
            5,
          );
          // Only one page is replayed. truncated tells the client it missed
          // more, so it should read the orders themselves (list_orders).
          return { events: [], cursor: page.cursor, truncated: page.truncated || page.hasMore };
        }
        return {
          events: page.events.map((e) => ({ eventId: e.eventId, timestamp: e.timestamp, data: e.data as never })),
          cursor: page.cursor,
          truncated: page.truncated,
          hasMore: page.hasMore,
          nextPollMs: NEXT_POLL_MS,
        };
      },
    });
  }
  return extension;
}
