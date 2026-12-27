import { env } from "cloudflare:workers";
import { z } from "zod";
import { SERVICES } from "../tenant/services";
import { inSpan } from "../spans";
import { TenantEnvelopeSchema, type TenantEnvelope } from "../tenant/names";
import { safeLogFields } from "../answers/errors";

// What travels on the learn-mcp-step-17-events queue. IDs only: never what an
// event says (that stays in the outbox, under row-level security) and never a
// webhook's address or secret (those stay in the subscriber's UserState).
//
// - publish: "this company has events to send". The consumer reads the outbox.
// - deliver: one event for one subscription. One message each, so a client
//   that is slow or down holds up nobody else's delivery, only its own.
export const EventMessageSchema = z.discriminatedUnion("kind", [
  // Publishing acts for no person, so it must say it is the events service.
  z.object({ kind: z.literal("publish"), tenant: TenantEnvelopeSchema.extend({ userId: z.literal(SERVICES.events.id) }) }),
  z.object({
    kind: z.literal("deliver"),
    // The event's own envelope: its company, whose action caused it, and which request.
    tenant: TenantEnvelopeSchema,
    eventId: z.uuid(),
    // Who receives it: a member of that same company (checked again before sending).
    subscriber: TenantEnvelopeSchema.shape.userId,
    subscriptionId: z.string().min(1).max(100),
    // Made once per delivery and kept through every retry, so the receiver can drop copies.
    webhookId: z.string().regex(/^msg_[0-9a-f]{32}$/),
  }),
]);
export type EventMessage = z.infer<typeof EventMessageSchema>;
/** A publish message for one company. requestId says which request or hourly run led to it. */
export const publishMessage = (orgId: string, requestId: string): EventMessage => ({ kind: "publish", tenant: { orgId, userId: SERVICES.events.id, requestId } });
export type DeliverMessage = Extract<EventMessage, { kind: "deliver" }>;

/** A random ID for one delivery. The Events spec forbids building it from the event's ID. */
export const newWebhookId = (): string => `msg_${crypto.randomUUID().replaceAll("-", "")}`;

// Queues takes at most 100 messages per sendBatch call.
export async function sendEventMessages(messages: EventMessage[], delaySeconds = 0): Promise<void> {
  for (let i = 0; i < messages.length; i += 100) {
    const group = messages.slice(i, i + 100);
    // One call can hold several companies' messages (the hourly catch-up), so the
    // span names none of them. They share the request that caused them.
    const facts = { "messaging.destination.name": env.EVENTS_QUEUE, "messaging.batch.message_count": group.length, "stockroom.request_id": group[0]!.tenant.requestId };
    await inSpan("queue.send", facts, () => env.EVENTS.sendBatch(group.map((body) => ({ body, contentType: "json" as const, delaySeconds }))));
  }
}

/**
 * Says "this company has events to send", after the transaction that wrote
 * them has committed. It never throws: the order is already saved, and the
 * events with it. If this message is lost, the hourly catch-up finds them.
 */
export async function requestPublish(tenant: TenantEnvelope): Promise<void> {
  try {
    await sendEventMessages([publishMessage(tenant.orgId, tenant.requestId)]);
  } catch (err) {
    console.error(JSON.stringify({ event: "event_publish_not_queued", orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
  }
}
