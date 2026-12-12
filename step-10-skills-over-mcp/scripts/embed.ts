// Loads one set of sample sales policies (policies/a or policies/b) into one
// company: splits each file into one passage per rule, embeds the passages,
// and replaces that company's documents with them. It also embeds the
// company's product descriptions, for find_products.
//
//   npm run embed:dev -- <company ID> <a|b>        the step-10-dev branch (.dev.vars.step-10-dev)
//   npm run embed:step-10 -- <company ID> <a|b>    the step-10 branch (.dev.vars.step-10)
//
// Set a has a 20% new-customer discount limit, set b 10% (policies/README.md).
// Give set a to your shared-tier company and set b to the dedicated one.
//
// The company must already have its sample data (npm run db:seed:*), and its
// tier must be set first (npm run tenant:set-tier:*), because this writes to
// the database the tenants table names for it, the same one the Worker reads.
//
// The embeddings come from Workers AI's bge-m3, the model the Worker uses to
// embed each question, with the API token in .dev.vars.workers-ai (see
// scripts/workers-ai.ts for the two lines it needs, and why the token is not
// called CLOUDFLARE_API_TOKEN).
//
// To try it without a token, set EMBEDDINGS=test first (PowerShell:
// $env:EMBEDDINGS = "test"). The rows are then marked test-lexicon-v1, and the
// deployed server will report a model mismatch until you embed with bge-m3.
//
// Running it again replaces each document, so it is safe to repeat.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { withTenant } from "../src/db/tenant.ts";
import { type Embedder, testEmbedder } from "../src/retrieval/embed.ts";
import { splitPolicy } from "../src/retrieval/split.ts";
import { embedProductDescriptions, replacePolicyDocument } from "../src/retrieval/store.ts";
import { connectionStringFrom } from "./migrate.ts";
import { databaseOf } from "./tenant-database.ts";
import { workersAiFromFile } from "./workers-ai.ts";

const SETS = ["a", "b"] as const;

function embedder(): Embedder {
  return process.env.EMBEDDINGS === "test" ? testEmbedder : workersAiFromFile();
}

async function main(): Promise<void> {
  const [envFile, orgId, set] = process.argv.slice(2);
  if (!envFile || !orgId || !set) throw new Error("Usage: npm run embed:dev -- <company ID> <a|b>");
  if (!(SETS as readonly string[]).includes(set)) throw new Error(`The policy set is "a" (20% limit) or "b" (10% limit), not "${set}".`);

  // Read and check every file before touching the database.
  const dir = join("policies", set);
  const documents = readdirSync(dir)
    .filter((file) => file.endsWith(".md"))
    .sort()
    .map((file) => splitPolicy(file, readFileSync(join(dir, file), "utf8")));

  const model = embedder();
  const binding = await databaseOf(connectionStringFrom(envFile), orgId);
  const url = connectionStringFrom(envFile, binding);
  const { host, pathname } = new URL(url);
  console.log(`Loading policy set ${set} into ${orgId} on ${host}${pathname} (${binding}), embedding with ${model.model}`);

  // One transaction for everything, acting for this company only.
  const result = await withTenant(url, { orgId }, async (db) => {
    const { rows } = await db.query<{ n: number }>("SELECT count(*)::int AS n FROM products WHERE org_id = $1", [orgId]);
    if (rows[0]!.n === 0) {
      throw new Error(`${orgId} has no products here. Seed it first (npm run db:seed:*), after setting its tier.`);
    }
    const loaded = [];
    for (const doc of documents) loaded.push(await replacePolicyDocument(db, orgId, doc, model, "npm run embed"));
    const products = await embedProductDescriptions(db, orgId, model);
    return { loaded, products };
  });

  for (const doc of result.loaded) console.log(`  ${doc.file.padEnd(18)} ${doc.passages} passages  (${doc.title})`);
  console.log(`  products           ${result.products} descriptions embedded`);
  console.log("Done.");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
