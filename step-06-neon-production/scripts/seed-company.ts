// Copies the demo company's sample sales into your own company, so your
// signed-in account sees data in Claude and ChatGPT.
//
//   npm run db:seed:dev -- <your company ID>        step-06-dev branch (.dev.vars.step-06-dev)
//   npm run db:seed:step-06 -- <your company ID>    step-06 branch (.dev.vars.step-06)
//
// It runs as the branch owner (OWNER_DATABASE_URL), like the migrations.
//
// Your company ID is the id column of D1's organization table, for example:
//   npx wrangler d1 execute learn-mcp-step-06-auth --remote --command "SELECT id, name FROM organization"
// (use --local instead of --remote for the company you made with `npm run dev`).
import { withDb } from "../src/db/client.ts";
import { copyDemoCompany } from "../src/db/seed.ts";
import { connectionStringFrom } from "./migrate.ts";

async function main(): Promise<void> {
  const [envFile, orgId] = process.argv.slice(2);
  if (!envFile || !orgId) throw new Error("Give your company ID: npm run db:seed:dev -- <company ID>");
  const url = connectionStringFrom(envFile);
  const { host, pathname } = new URL(url);
  console.log(`Copying the demo company into ${orgId} on ${host}${pathname} (from ${envFile})`);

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
