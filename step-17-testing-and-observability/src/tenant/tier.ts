import { connectionStringFor, readRoute, type Route, SHARED_ROUTE } from "../db/router";
import { tracedTransaction } from "../db/traced";

// Looks up which tier a company is on, and so which database holds its data,
// from the tenants table in the shared database (db/migrations/0007). It runs
// once per request, from resolveTenant, in a transaction acting for that
// company, so row-level security shows it only that company's row.
export function routeFromSharedDatabase(orgId: string): Promise<Route> {
  return tracedTransaction(SHARED_ROUTE.database, connectionStringFor(SHARED_ROUTE), { orgId }, (db) => readRoute(db, orgId));
}
