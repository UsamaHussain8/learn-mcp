import { env } from "cloudflare:workers";
import { forTenant } from "../db/for-tenant";
import { tenantKey } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { Playbook, type PlaybookPatch, readPlaybook, writePlaybook } from "./playbook";

// The company's playbook for a request, read through the Workers KV cache the
// same way as its settings (src/settings/settings.ts):
// - Neon is the source of truth, under row-level security, in the company's
//   own tenant database (shared or dedicated: forTenant picks).
// - KV holds a copy under org:<orgId>:playbook, built only with tenantKey.
// - Every update deletes that key. KV is eventually consistent, so another
//   location may serve the old copy for up to about 60 seconds.

const CACHE_TTL_SECONDS = 300;

export function playbookKey(tenant: Pick<Tenant, "orgId">): string {
  return tenantKey(tenant, "playbook");
}

export async function getCompanyPlaybook(tenant: Tenant): Promise<Playbook> {
  const key = playbookKey(tenant);
  const cached = Playbook.safeParse(await env.TENANT_CACHE.get(key, "json"));
  // A cached value that doesn't match the schema is ignored, not trusted.
  if (cached.success) return cached.data;
  const playbook = await forTenant(tenant, (db) => readPlaybook(db, tenant.orgId));
  await env.TENANT_CACHE.put(key, JSON.stringify(playbook), { expirationTtl: CACHE_TTL_SECONDS });
  return playbook;
}

// Saves first, then clears the cache. The caller must already have checked the role.
export async function updateCompanyPlaybook(tenant: Tenant, patch: PlaybookPatch): Promise<Playbook> {
  const playbook = await forTenant(tenant, (db) => writePlaybook(db, tenant.orgId, patch, tenant.userId));
  await env.TENANT_CACHE.delete(playbookKey(tenant));
  return playbook;
}
