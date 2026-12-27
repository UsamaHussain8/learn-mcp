import { withDb, type Db } from "./client.ts";

// The one place that sets which company a transaction acts for
// (book lesson 19.9). Row-level security (db/migrations/0006) shows each
// statement only the rows whose org_id equals app.tenant_id.
//
// Two rules make that safe behind a connection pool:
// - The setting is made with set_config(..., true): it lasts until this
//   transaction ends, never for the session. Hyperdrive hands the same
//   connection to another request, maybe another company's, as soon as this
//   transaction ends, and a session setting would still be there.
// - The company is a parameter ($1), never pasted into the SQL text.
//
// The company always comes from the verified token (the Tenant), never from a
// tool argument. No tool can ask for another company.

// dbRole: for a background service (src/tenant/services.ts), the smaller role
// this one transaction runs as. Left out, it runs as the role that signed in.
export type TenantContext = { orgId: string; dbRole?: string };

// "commit" keeps what work wrote. "rollback" runs work exactly the same way,
// then undoes every write: create_order uses it to preview an order with all
// the real checks and prices, while saving nothing.
export type Outcome = "commit" | "rollback";

// Runs work inside one transaction acting for one company, on a connection
// you already have. Commits if work succeeds (unless outcome is "rollback"),
// rolls back if it throws.
export async function inTenant<T>(db: Db, ctx: TenantContext, work: (db: Db) => Promise<T>, outcome: Outcome = "commit"): Promise<T> {
  if (!ctx.orgId) throw new Error("No company to act for.");
  await db.query("BEGIN");
  try {
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [ctx.orgId]);
    // Also for this transaction only. Postgres allows it only for a role we are a member of.
    if (ctx.dbRole) await db.query("SELECT set_config('role', $1, true)", [ctx.dbRole]);
    const result = await work(db);
    await db.query(outcome === "commit" ? "COMMIT" : "ROLLBACK");
    return result;
  } catch (err) {
    // If the connection is gone, Postgres has already rolled back.
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

// For a vector search: if the planner uses the HNSW index (db/migrations/0011),
// keep scanning until enough of THIS company's passages are found, nearest
// first. Without it, the index hands back its 40 nearest from all companies,
// the company filter removes the others, and a small company can get none back
// and abstain wrongly. Needs pgvector 0.8 or later (Neon has it).
//
// It says nothing about who the company is. It lives here so that no other
// file ever needs set_config (ARCHITECTURE.md). Like the company setting, it
// lasts for this transaction only, so call it inside one.
export async function scanUntilEnough(db: Db): Promise<void> {
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");
}

// Opens a connection to connectionString and runs work in one transaction
// acting for one company. The Node scripts call this with the owner's string;
// tools call forTenant (src/db/for-tenant.ts), which supplies Hyperdrive's.
export function withTenant<T>(
  connectionString: string,
  ctx: TenantContext,
  work: (db: Db) => Promise<T>,
  outcome: Outcome = "commit",
): Promise<T> {
  return withDb(connectionString, (db) => inTenant(db, ctx, work, outcome));
}
