import { env } from "cloudflare:workers";
import type { Db } from "./client";
import { type Outcome, type TenantContext, withTenant } from "./tenant";

// How every tool reaches Neon: through Hyperdrive, as stockroom_connector, in
// one transaction acting for the caller's company. Pass the Caller (from the
// verified token) as ctx. A query run any other way has no company set, and
// row-level security shows it nothing.
// outcome "rollback" runs the same work and then undoes its writes (a preview).
export function forTenant<T>(ctx: TenantContext, work: (db: Db) => Promise<T>, outcome: Outcome = "commit"): Promise<T> {
  return withTenant(env.HYPERDRIVE.connectionString, ctx, work, outcome);
}
