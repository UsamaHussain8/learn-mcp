// Copies the demo company's sample sales into your own company, so your
// signed-in account sees data in Claude and ChatGPT. It writes to the database
// that holds that company's data: the shared one, or its dedicated one if
// scripts/set-tier.ts put it there (the demo company's rows are in every
// tenant database, because every database gets the same migrations).
//
//   npm run db:seed:dev -- <your company ID>        step-10-dev branch (.dev.vars.step-10-dev)
//   npm run db:seed:step-10 -- <your company ID>    step-10 branch (.dev.vars.step-10)
//
// It runs as the owner, like the migrations.
//
// Your company ID is the id column of D1's organization table, for example:
//   npx cf d1 query 9b185b03-12fe-4cc7-b343-a1dc0b7597d9 --sql "SELECT id, name FROM organization"
// (it reads the deployed database; add --local for the company you made with `npm run dev`).
import { withDb } from "../src/db/client.ts";
import { copyDemoCompany } from "../src/db/seed.ts";
import { connectionStringFrom } from "./migrate.ts";
import { databaseOf } from "./tenant-database.ts";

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
