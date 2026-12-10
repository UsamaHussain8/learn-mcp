// Puts one company on a tier: its row in the tenants table of the SHARED
// database (db/migrations/0007), which the tenant router reads on every request.
//
//   npm run tenant:set-tier:step-09 -- <company ID> dedicated HYPERDRIVE_DEDICATED_1
//   npm run tenant:set-tier:step-09 -- <company ID> shared
//   (tenant:set-tier:dev for the step-09-dev branch)
//
// An operator's job, run as the owner, never a tool. Move the company's data
// FIRST: the router sends its very next request to the new database, and it
// sees only what is there. A brand-new company has nothing to move; seed it
// with npm run db:seed:* afterwards, which follows the new tier.
import { withDb } from "../src/db/client.ts";
import { DEDICATED_BINDINGS } from "../src/db/bindings.ts";
import { inTenant } from "../src/db/tenant.ts";
import { connectionStringFrom } from "./migrate.ts";

const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

async function main(): Promise<void> {
  const [envFile, orgId, tier, binding] = process.argv.slice(2);
  if (!envFile || !orgId || !tier) throw new Error("Usage: npm run tenant:set-tier:step-09 -- <company ID> shared|dedicated [binding]");
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID from the organization table.`);
  if (tier === "dedicated" && !(DEDICATED_BINDINGS as readonly string[]).includes(binding ?? "")) {
    throw new Error(`A dedicated company needs one of these bindings: ${DEDICATED_BINDINGS.join(", ")}.`);
  }
  if (tier !== "dedicated" && tier !== "shared") throw new Error('The tier must be "shared" or "dedicated".');

  const url = connectionStringFrom(envFile);
  // Acting for that company, as row-level security on tenants requires.
  await withDb(url, (db) =>
    inTenant(db, { orgId }, async (tx) => {
      if (tier === "shared") {
        // No row means shared, so the row goes.
        await tx.query("DELETE FROM tenants WHERE org_id = $1", [orgId]);
      } else {
        await tx.query(
          `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)
           ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database_binding = EXCLUDED.database_binding`,
          [orgId, binding],
        );
      }
    }),
  );
  console.log(tier === "shared" ? `${orgId} is on the shared tier.` : `${orgId} is on the dedicated tier, in ${binding}.`);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
