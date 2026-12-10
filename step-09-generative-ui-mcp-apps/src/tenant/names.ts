import { z } from "zod";
import type { Tenant } from "./tenant";

// Tenant-scoped names for everything the server stores or sends outside
// Postgres, where row-level security can't help (book lesson 18.12). Every
// KV key, Durable Object name and background message starts with the company,
// and is built here from the verified tenant, never by hand and never from
// tool input. Later steps use these: Durable Objects (step 11), Queues (12),
// Workflows (13), Tasks (14) and Events (15).

// A piece of a name: letters, digits and . _ - only. No ":" (the separator),
// so ("a:b") and ("a", "b") can never build the same key, and no empty part.
const NamePart = /^[A-Za-z0-9._-]{1,128}$/;

function checkPart(value: string, what: string): string {
  if (!NamePart.test(value)) {
    throw new Error(`${what} must be 1 to 128 letters, digits, ".", "_" or "-", got ${JSON.stringify(value)}`);
  }
  return value;
}

// A Workers KV key for this company: org:<orgId>:<part>:<part>...
//   tenantKey(tenant, "settings")           -> "org:abc123:settings"
//   tenantKey(tenant, "cache", "summary")   -> "org:abc123:cache:summary"
// Needs at least one part, so nothing can be written at the bare company prefix.
export function tenantKey(ctx: Pick<Tenant, "orgId">, ...parts: [string, ...string[]]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  const org = checkPart(ctx.orgId, "orgId");
  return ["org", org, ...parts.map((p) => checkPart(p, "Key part"))].join(":");
}

// The name of a Durable Object, which also picks its ID (idFromName).
// - "user" (default): one object per person per company, for drafts and
//   per-person limits: org:<orgId>:user:<userId>
// - "company": one object for the whole company, for company-wide limits and
//   quotas: org:<orgId>
// The same person in two companies gets two different objects.
export function tenantObjectName(ctx: Pick<Tenant, "orgId" | "userId">, scope: "user" | "company" = "user"): string {
  const org = checkPart(ctx.orgId, "orgId");
  return scope === "company" ? `org:${org}` : `org:${org}:user:${checkPart(ctx.userId, "userId")}`;
}

// What every queue message, Workflow run, task and event carries, so the
// handler knows which company and person it acts for, and can re-check that
// person's membership and role right before each consequential action.
// It holds IDs only: never a token, a role or a tier, because those can
// change between when the work is queued and when it runs.
export const TenantEnvelopeSchema = z.object({
  orgId: z.string().regex(NamePart),
  userId: z.string().regex(NamePart),
  requestId: z.string().min(1).max(128),
});

export type TenantEnvelope = z.infer<typeof TenantEnvelopeSchema>;

export function tenantEnvelope(ctx: Pick<Tenant, "orgId" | "userId" | "requestId">): TenantEnvelope {
  return TenantEnvelopeSchema.parse({ orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId });
}

// For a consumer: checks a message's envelope before anything else runs.
// Returns null for a missing or malformed one, so the consumer can drop it
// with a clear reason instead of guessing a company.
export function readTenantEnvelope(value: unknown): TenantEnvelope | null {
  const parsed = TenantEnvelopeSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
