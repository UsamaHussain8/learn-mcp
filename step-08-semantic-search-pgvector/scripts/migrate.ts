// Applies the numbered SQL files in db/migrations/ to EVERY tenant database
// of one Neon branch, in order, and records which ones ran in each (see
// src/db/migrations.ts for the rules):
//
//   npm run db:migrate:all:dev        the step-08-dev branch, from .dev.vars.step-08-dev
//   npm run db:migrate:all:step-08    the step-08 branch (production), from .dev.vars.step-08
//
// "Every tenant database" means the shared database and each dedicated one
// listed in src/db/bindings.ts. The env file holds the OWNER's direct string
// for each:
//   OWNER_DATABASE_URL                        the shared database
//   OWNER_DATABASE_URL_HYPERDRIVE_DEDICATED_1 the first dedicated database
// If any of them is missing the script stops before touching anything, so the
// databases can't drift apart (book lesson 19.6). It also stops at the first
// database that fails, and says which ones are already done; run it again once
// fixed, and the finished ones report nothing to apply.
//
// Only these scripts use the owner: the Worker signs in through Hyperdrive as
// stockroom_connector, which can't change the schema. The owner strings are
// never in .dev.vars, because wrangler dev hands .dev.vars to the Worker.
//
// It runs in Node (22.18 or newer runs TypeScript directly), not in the Worker,
// and reads the connection strings from a git-ignored file you name, so they
// never appear in a command, the shell history or git.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { type DatabaseBinding, DEDICATED_BINDINGS, ownerUrlVariable } from "../src/db/bindings.ts";
import { withDb } from "../src/db/client.ts";
import { applyMigrations, type Migration } from "../src/db/migrations.ts";

const MIGRATIONS_DIR = "db/migrations";

export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

function readEnvFile(envFile: string): Record<string, string | undefined> {
  try {
    return parseEnv(readFileSync(envFile, "utf8"));
  } catch {
    throw new Error(`Can't read ${envFile}. Create it with an OWNER_DATABASE_URL= line (see .dev.vars.example).`);
  }
}

function checkUrl(url: string | undefined, variable: string, envFile: string): string {
  if (!url || url.includes("USER:PASSWORD") || url.includes(":PASSWORD@")) {
    throw new Error(`Set ${variable} in ${envFile} to that database owner's direct connection string.`);
  }
  return url;
}

// The shared database's owner string (used by the seed and tier scripts too).
export function connectionStringFrom(envFile: string, binding: DatabaseBinding = "HYPERDRIVE"): string {
  const variable = ownerUrlVariable(binding);
  return checkUrl(readEnvFile(envFile)[variable], variable, envFile);
}

// Every tenant database, shared first. Throws if any owner string is missing.
export function tenantDatabases(envFile: string): { binding: DatabaseBinding; url: string }[] {
  const values = readEnvFile(envFile);
  return (["HYPERDRIVE", ...DEDICATED_BINDINGS] as DatabaseBinding[]).map((binding) => {
    const variable = ownerUrlVariable(binding);
    return { binding, url: checkUrl(values[variable], variable, envFile) };
  });
}

async function main(): Promise<void> {
  const envFile = process.argv[2];
  if (!envFile) throw new Error("Name the env file: npm run db:migrate:all:dev or npm run db:migrate:all:step-08");
  const databases = tenantDatabases(envFile);
  const migrations = readMigrations();
  const done: string[] = [];

  for (const { binding, url } of databases) {
    // Show which database without printing the password.
    const { host, pathname } = new URL(url);
    console.log(`${binding}: migrating ${host}${pathname} (from ${envFile})`);
    try {
      const { applied, skipped } = await withDb(url, (db) => applyMigrations(db, migrations));
      for (const name of skipped) console.log(`  already applied  ${name}`);
      for (const name of applied) console.log(`  applied          ${name}`);
      console.log(applied.length ? `  ${applied.length} migration(s) applied.` : "  Nothing to apply: up to date.");
    } catch (err) {
      const finished = done.length ? `Finished before this: ${done.join(", ")}.` : "No database was finished.";
      throw new Error(`${binding} failed, so the run stopped. ${finished} Fix it and run again.\n${err instanceof Error ? err.message : String(err)}`);
    }
    done.push(binding);
  }
  console.log(`Done: all ${databases.length} tenant databases are on the same migrations.`);
}

// Run only when started as a script, not when the test config imports readMigrations.
if (import.meta.filename === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
