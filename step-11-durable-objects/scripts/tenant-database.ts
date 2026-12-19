// Which database holds a company's data, looked up the way the router does
// (src/db/router.ts), but as the owner, from a Node script. Used by the seed
// and embed scripts, so each writes where the Worker will later read.
import { DEDICATED_BINDINGS, type DatabaseBinding } from "../src/db/bindings.ts";
import { withTenant } from "../src/db/tenant.ts";

// The company's tenants row, read on the SHARED database. No row: shared tier.
export async function databaseOf(sharedUrl: string, orgId: string): Promise<DatabaseBinding> {
  const binding = await withTenant(sharedUrl, { orgId }, async (db) => {
    const { rows } = await db.query<{ database_binding: string | null }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]);
    return rows[0]?.database_binding ?? null;
  });
  if (binding === null) return "HYPERDRIVE";
  if (!(DEDICATED_BINDINGS as readonly string[]).includes(binding)) throw new Error(`${orgId} names an unknown database (${binding}).`);
  return binding as DatabaseBinding;
}
