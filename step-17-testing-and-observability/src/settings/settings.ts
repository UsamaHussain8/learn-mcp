import { env } from "cloudflare:workers";
import { z } from "zod";
import type { Db } from "../db/client";
import { forTenant } from "../db/for-tenant";
import { tenantKey } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields } from "../answers/errors";
import { CURRENCIES, type Currency } from "./currencies";

// Each company's own settings (db/migrations/0008_company_settings.sql), read
// through a Workers KV cache (book lesson 19.11).
//
// - Neon is the source of truth, under row-level security, in the company's
//   own tenant database (shared or dedicated: forTenant picks).
// - KV holds a copy under org:<orgId>:settings, built only with tenantKey, so
//   one company's cached settings can never be read under another's key.
// - Every update deletes that key, so the next read fetches the new values.
//   KV is eventually consistent: another location may serve the old copy for
//   up to about 60 seconds after an update. Fine for settings; not for money.

export { CURRENCIES, type Currency };

export const Settings = z.object({
  currency: z.enum(CURRENCIES).describe("The currency the company reports in, as an ISO 4217 code."),
  fiscal_year_start_month: z.number().int().min(1).max(12).describe("The month the company's fiscal year starts: 1 = January ... 12 = December."),
  // Called sales_threshold until step 17, and still called that in the database
  // (company_settings.sales_threshold): readSettings and writeSettings are the
  // only places that know the old name. It is about ONE order. The month's goal
  // is monthly_sales_target, in the playbook, which is what the
  // sales.threshold_reached event watches.
  large_order_from: z.number().min(0).nullable().describe("The order total, in the company's currency, from which an order counts as large. null if not set."),
});
export type Settings = z.infer<typeof Settings>;

// What a company has until an admin changes something. The sample data is in
// Pakistani rupees, and Pakistan's fiscal year starts in July.
export const DEFAULT_SETTINGS: Settings = Object.freeze({ currency: "PKR", fiscal_year_start_month: 7, large_order_from: null });

export type SettingsPatch = Partial<Settings>;

// How long a cached copy may live even if nobody updates the settings.
const CACHE_TTL_SECONDS = 300;

export function settingsKey(tenant: Pick<Tenant, "orgId">): string {
  return tenantKey(tenant, "settings");
}

// --- Postgres: inside a transaction acting for the company ------------------

export async function readSettings(db: Db, orgId: string): Promise<Settings> {
  const { rows } = await db.query<{ currency: string; fiscal_year_start_month: number; large_order_from: string | null }>(
    "SELECT currency, fiscal_year_start_month, sales_threshold AS large_order_from FROM company_settings WHERE org_id = $1",
    [orgId],
  );
  const row = rows[0];
  if (!row) return DEFAULT_SETTINGS;
  return Settings.parse({
    currency: row.currency,
    fiscal_year_start_month: row.fiscal_year_start_month,
    // numeric comes back as a string, so it keeps every digit; we show it as a number.
    large_order_from: row.large_order_from === null ? null : Number(row.large_order_from),
  });
}

// Writes the whole row: the current values with the patch applied. The
// INSERT covers a company still on its defaults.
export async function writeSettings(db: Db, orgId: string, patch: SettingsPatch, userId: string): Promise<Settings> {
  const next = Settings.parse({ ...(await readSettings(db, orgId)), ...patch });
  await db.query(
    `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_at, updated_by)
     VALUES ($1, $2, $3, $4, now(), $5)
     ON CONFLICT (org_id) DO UPDATE SET
       currency = EXCLUDED.currency,
       fiscal_year_start_month = EXCLUDED.fiscal_year_start_month,
       sales_threshold = EXCLUDED.sales_threshold,
       updated_at = now(),
       updated_by = EXCLUDED.updated_by`,
    [orgId, next.currency, next.fiscal_year_start_month, next.large_order_from, userId],
  );
  return next;
}

// --- Through the cache --------------------------------------------------------

export async function getCompanySettings(tenant: Tenant): Promise<Settings> {
  const key = settingsKey(tenant);
  const cached = Settings.safeParse(await env.TENANT_CACHE.get(key, "json"));
  // A cached value that doesn't match the schema is ignored, not trusted.
  if (cached.success) return cached.data;
  const settings = await forTenant(tenant, (db) => readSettings(db, tenant.orgId));
  await env.TENANT_CACHE.put(key, JSON.stringify(settings), { expirationTtl: CACHE_TTL_SECONDS });
  return settings;
}

// Saves first, then clears the cache, so a reader never caches a value that
// is about to change back. The caller must already have checked the role.
export async function updateCompanySettings(tenant: Tenant, patch: SettingsPatch): Promise<Settings> {
  const settings = await forTenant(tenant, (db) => writeSettings(db, tenant.orgId, patch, tenant.userId));
  await env.TENANT_CACHE.delete(settingsKey(tenant));
  return settings;
}

// The currency to label a sales tool's amounts with, for this request's own
// company (from the verified token, never from input). If the settings can't
// be read (KV or Neon briefly unavailable), the tool still answers, labelled
// with the default currency, and the failure is logged. It is only a label:
// the amounts themselves come from the sales query, which has already
// succeeded, and refusing a whole sales answer over its label would be worse.
// The settings live in the same tenant database as the sales data, so in
// practice a read that fails here fails the sales query too.
export async function currencyFor(tenant: Tenant): Promise<Currency> {
  try {
    return (await getCompanySettings(tenant)).currency;
  } catch (err) {
    console.error(JSON.stringify({ settings: "currency unavailable, using the default", requestId: tenant.requestId, ...safeLogFields(err) }));
    return DEFAULT_SETTINGS.currency;
  }
}
