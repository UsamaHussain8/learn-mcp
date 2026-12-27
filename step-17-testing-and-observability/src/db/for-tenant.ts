import type { Service } from "../tenant/services";
import type { Db } from "./client";
import { connectionStringFor, type Route } from "./router";
import type { Outcome, TenantContext } from "./tenant";
import { tracedTransaction } from "./traced";

// How every tool reaches Postgres: in one transaction acting for the
// request's company, as stockroom_connector, through the Hyperdrive config of
// the database that holds that company's data. Pass the request's Tenant
// (from the verified token, src/tenant/tenant.ts) as ctx.
//
// This is the tenant router's only door. A shared-tier company goes to the
// shared database (HYPERDRIVE), a dedicated one to its own (for example
// HYPERDRIVE_DEDICATED_1), and the tool calling it can't tell which: it gets
// the same kind of transaction either way. Row-level security applies in
// both, so a request that ever reached the wrong database would still see
// nothing of another company's.
// outcome "rollback" runs the same work and then undoes its writes (a preview).
export function forTenant<T>(
  ctx: TenantContext & Pick<Route, "database"> & { requestId?: string },
  work: (db: Db) => Promise<T>,
  outcome: Outcome = "commit",
): Promise<T> {
  return tracedTransaction(ctx.database, connectionStringFor(ctx), { orgId: ctx.orgId, requestId: ctx.requestId }, work, outcome);
}

// The same, for background work with no person behind it: the transaction runs
// as the service's own database role, which can do that one job and no more.
export function forService<T>(service: Service, ctx: TenantContext & Pick<Route, "database">, work: (db: Db) => Promise<T>): Promise<T> {
  return tracedTransaction(ctx.database, connectionStringFor(ctx), { orgId: ctx.orgId, dbRole: service.dbRole }, work);
}
