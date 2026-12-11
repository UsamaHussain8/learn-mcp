import { env } from "cloudflare:workers";
import { type DatabaseBinding, DEDICATED_BINDINGS, type DedicatedBinding } from "./bindings";
import type { Db } from "./client";

// The tenant router: which database holds a company's data (TENANCY.md).
//
// - "shared" companies: the shared database, through the HYPERDRIVE binding,
//   kept apart from each other by row-level security.
// - "dedicated" companies: their own Neon database, through their own
//   Hyperdrive binding, named in the tenants table (db/migrations/0007).
//
// Tools never call this. They call forTenant (src/db/for-tenant.ts) with the
// request's tenant, and forTenant asks connectionStringFor which database to
// open. So no tool knows, or can choose, which tier it is on.

export type Tier = "shared" | "dedicated";
export type { DatabaseBinding };

export type Route = Readonly<{ tier: Tier; database: DatabaseBinding }>;

export const SHARED_ROUTE: Route = Object.freeze({ tier: "shared", database: "HYPERDRIVE" });

export class RouteError extends Error {}

function isDedicatedBinding(name: string): name is DedicatedBinding {
  return (DEDICATED_BINDINGS as readonly string[]).includes(name);
}

// Reads the company's route. Run it inside a transaction acting for that
// company (inTenant), on the SHARED database: row-level security then shows
// only that company's row. No row means the shared tier.
export async function readRoute(db: Db, orgId: string): Promise<Route> {
  const { rows } = await db.query<{ tier: string; database_binding: string | null }>(
    "SELECT tier, database_binding FROM tenants WHERE org_id = $1",
    [orgId],
  );
  const row = rows[0];
  if (!row || row.tier === "shared") return SHARED_ROUTE;
  if (row.tier === "dedicated" && row.database_binding && isDedicatedBinding(row.database_binding)) {
    return Object.freeze({ tier: "dedicated", database: row.database_binding });
  }
  // Fail closed: never fall back to the shared database for a company that is
  // meant to be somewhere else.
  throw new RouteError(`Company ${orgId} has an unknown database route (${row.tier}, ${row.database_binding ?? "none"}).`);
}

// The connection string for a route's database. Each binding is a Hyperdrive
// config with caching off, signed in as stockroom_connector.
export function connectionStringFor(route: Pick<Route, "database">): string {
  const binding = (env as unknown as Record<string, Hyperdrive | undefined>)[route.database];
  // A route naming a binding this deployment doesn't have is a setup mistake
  // (cloudflare.config.ts and DEDICATED_BINDINGS disagree). Refuse rather than guess.
  if (!binding?.connectionString) throw new RouteError(`This Worker has no ${route.database} binding.`);
  return binding.connectionString;
}
