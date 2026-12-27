import { env } from "cloudflare:test";
import type { WebhookSendRequest } from "@modelcontextprotocol/server/ext/events";
import { withDb } from "../../src/db/client";
import { forTenant } from "../../src/db/for-tenant";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import type { EventMessage } from "../../src/events/messages";
import { recordOrderEvents } from "../../src/events/outbox";
import { defaultEventDeps, type EventDeps } from "../../src/events/publish";
import type { Sent } from "../../src/events/webhook-send";
import type { QueueMessage } from "../../src/imports/consumer";
import { createOrder } from "../../src/sales/create-order";
import { userStateFor } from "../../src/state/user-state-stub";
import { type SignedIn, signUpAndConnect } from "../oauth";

export const DARBAR = "info@datadarbar.example";
export const DESK = "Oak Office Desk";

export type Person = SignedIn & { orgId: string; userId: string };

/** A new person, who is the admin of a new company with the sample data. */
export async function company(name: string): Promise<Person> {
  const who = await signUpAndConnect(name);
  const orgId = who.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
  return { ...who, orgId, userId: who.claims.sub as string };
}

export async function addMember(orgId: string, userId: string, role: "member" | "admin" = "member"): Promise<void> {
  await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
    .bind(crypto.randomUUID(), orgId, userId, role, new Date().toISOString())
    .run();
}

export async function demote(orgId: string, userId: string): Promise<void> {
  await env.DB.prepare('UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?').bind("member", orgId, userId).run();
}

export async function removeMember(orgId: string, userId: string): Promise<void> {
  await env.DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?').bind(orgId, userId).run();
}

export type OutboxRow = { seq: number; event_id: string; name: string; payload: Record<string, unknown>; user_id: string; request_id: string; published_at: Date | null };

export function outbox(orgId: string): Promise<OutboxRow[]> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, async (db) => (await db.query<OutboxRow>("SELECT * FROM event_outbox WHERE org_id = $1 ORDER BY seq", [orgId])).rows);
}

export function setTarget(orgId: string, target: number | null): Promise<unknown> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
    db.query(
      `INSERT INTO company_playbook (org_id, monthly_sales_target, updated_by) VALUES ($1, $2, 'test')
       ON CONFLICT (org_id) DO UPDATE SET monthly_sales_target = EXCLUDED.monthly_sales_target`,
      [orgId, target],
    ),
  );
}

/** Saves an order with its events, as the tools do, but tells no queue, so the test decides what happens next. */
export function saveOrder(p: Person, { date = "2026-11-02", quantity = 1, outcome = "commit" as "commit" | "rollback" } = {}) {
  return forTenant(
    { orgId: p.orgId, database: "HYPERDRIVE" },
    async (db) => {
      const order = await createOrder(db, p.orgId, { customer: DARBAR, orderDate: date, lines: [{ product: DESK, quantity }] });
      await recordOrderEvents(db, { orgId: p.orgId, userId: p.userId, requestId: "test-request" }, order, { announceOrder: true });
      return order;
    },
    outcome,
  );
}

export const SECRET = `whsec_${btoa("0123456789abcdef0123456789abcdef")}`;

/** Puts a subscription straight into the person's UserState, as events/subscribe does after the handshake. */
export async function subscribe(p: Pick<Person, "orgId" | "userId">, url: string, name = "order.created", ttlMs = 3_600_000): Promise<string> {
  const id = `sub_${crypto.randomUUID()}`;
  const now = Date.now();
  const record = { id, principal: `org:${p.orgId}:user:${p.userId}`, name, arguments: {}, url, secret: SECRET, createdAt: now, expiresAt: now + ttlMs };
  await userStateFor(p).putSubscription({ id, name, createdAt: now, expiresAt: now + ttlMs, json: JSON.stringify(record) });
  return id;
}

/** Stands in for the queue and the internet: remembers what was queued and what was POSTed. */
export function fakeWorld(answer: (request: WebhookSendRequest) => Sent | Promise<Sent> = () => ({ outcome: { status: 200, body: "" } })) {
  const queued: EventMessage[] = [];
  const posts: WebhookSendRequest[] = [];
  const deps: EventDeps = {
    ...defaultEventDeps(),
    queue: async (messages) => void queued.push(...messages),
    post: async (request) => {
      posts.push(request);
      return answer(request);
    },
  };
  return { queued, posts, deps };
}

export type FakeMessage = QueueMessage & { outcome: "pending" | "ack" | "retry"; delay?: number };

export function fakeMessage(body: unknown, attempts = 1): FakeMessage {
  const m: FakeMessage = {
    id: crypto.randomUUID(),
    body,
    attempts,
    outcome: "pending",
    ack: () => void (m.outcome = "ack"),
    retry: (options?: QueueRetryOptions) => {
      m.outcome = "retry";
      m.delay = options?.delaySeconds;
    },
  };
  return m;
}
