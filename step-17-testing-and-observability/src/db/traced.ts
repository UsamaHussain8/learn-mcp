import { inSpan, whose } from "../spans";
import type { Db } from "./client";
import type { DatabaseBinding } from "./router";
import { type Outcome, type TenantContext, withTenant } from "./tenant";

// Every Postgres transaction the Worker makes goes through here, so each one
// has a span. It isn't in tenant.ts because the Node scripts use that file too,
// and spans exist only in the Workers runtime.
//
// Two spans, one inside the other:
// - db.transaction: all of it, from opening the connection to closing it.
// - db.work: only our queries. The time in db.transaction but not in db.work
//   went on connecting, BEGIN, setting the company, and COMMIT. A slow
//   db.transaction with a quick db.work means the connection is slow (Neon
//   waking up, Hyperdrive), not the query.
//
// database is the binding's name (HYPERDRIVE), never the connection string.
export function tracedTransaction<T>(
  database: DatabaseBinding,
  connectionString: string,
  ctx: TenantContext & { requestId?: string },
  work: (db: Db) => Promise<T>,
  outcome: Outcome = "commit",
): Promise<T> {
  return inSpan("db.transaction", { ...whose(ctx), "db.system.name": "postgresql", "stockroom.database": database, "stockroom.db_role": ctx.dbRole, "stockroom.db_outcome": outcome }, () =>
    withTenant(connectionString, { orgId: ctx.orgId, dbRole: ctx.dbRole }, (db) => inSpan("db.work", {}, () => work(db)), outcome),
  );
}
