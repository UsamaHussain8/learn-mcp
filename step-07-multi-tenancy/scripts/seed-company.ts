// Copies the demo company's sample sales into your own company, so your
// signed-in account sees data in Claude and ChatGPT. It writes to the database
// that holds that company's data: the shared one, or its dedicated one if
// scripts/set-tier.ts put it there (the demo company's rows are in every
// tenant database, because every database gets the same migrations).
//
//   npm run db:seed:dev -- <your company ID>        step-07-dev branch (.dev.vars.step-07-dev)
//   npm run db:seed:step-07 -- <your company ID>    step-07 branch (.dev.vars.step-07)
//
// It runs as the owner, like the migrations.
//
// Your company ID is the id column of D1's organization table, for example:
//   npx wrangler d1 execute learn-mcp-step-07-auth --remote --command "SELECT id, name FROM organization"
// (use --local instead of --remote for the company you made with `npm run dev`).
import { DEDICATED_BINDINGS, type DatabaseBinding } from "../src/db/bindings.ts";
import { withDb } from "../src/db/client.ts";
import { copyDemoCompany } from "../src/db/seed.ts";
import { withTenant } from "../src/db/tenant.ts";
import { connectionStringFrom } from "./migrate.ts";

// The same lookup the router makes, as the owner: the company's tenants row.
async function databaseOf(sharedUrl: string, orgId: string): Promise<DatabaseBinding> {
  const binding = await withTenant(sharedUrl, { orgId }, async (db) => {
    const { rows } = await db.query<{ database_binding: string | null }>("SELECT database_binding FROM tenants WHERE org_id = $1", [orgId]);
    return rows[0]?.database_binding ?? null;
  });
  if (binding === null) return "HYPERDRIVE";
  if (!(DEDICATED_BINDINGS as readonly string[]).includes(binding)) throw new Error(`${orgId} names an unknown database (${binding}).`);
  return binding as DatabaseBinding;
}

async function main(): Promise<void> {
  const [envFile, orgId] = process.argv.slice(2);
  if (!envFile || !orgId) throw new Error("Give your company ID: npm run db:seed:dev -- <company ID>");
  const binding = await databaseOf(connectionStringFrom(envFile), orgId);
  const url = connectionStringFrom(envFile, binding);
  const { host, pathname } = new URL(url);
  console.log(`Copying the demo company into ${orgId} on ${host}${pathname} (${binding}, from ${envFile})`);

  const result = await withDb(url, (db) => copyDemoCompany(db, orgId));
  console.log(
    result.copied
      ? `Done: ${result.customers} customers, ${result.products} products, ${result.orders} orders, ${result.orderItems} order lines.`
      : "Nothing copied: that company already has orders.",
  );
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
