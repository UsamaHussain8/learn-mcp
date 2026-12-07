// Applies the numbered SQL files in db/migrations/ to a Neon branch, in order,
// and records which ones ran (see src/db/migrations.ts for the rules).
//
//   npm run db:migrate            the dev branch, DATABASE_URL from .dev.vars
//   npm run db:migrate:step-05    the step-05 branch, DATABASE_URL from .dev.vars.step-05
//
// It runs in Node (22.18 or newer runs TypeScript directly), not in the Worker,
// and reads the connection string from a git-ignored file you name, so the
// string never appears in a command, the shell history or git.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseEnv } from "node:util";
import { withDb } from "../src/db/client.ts";
import { applyMigrations, type Migration } from "../src/db/migrations.ts";

const MIGRATIONS_DIR = "db/migrations";

export function readMigrations(dir = MIGRATIONS_DIR): Migration[] {
  return readdirSync(dir)
    .filter((file) => file.endsWith(".sql"))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), "utf8") }));
}

export function connectionStringFrom(envFile: string): string {
  let text: string;
  try {
    text = readFileSync(envFile, "utf8");
  } catch {
    throw new Error(`Can't read ${envFile}. Create it with a DATABASE_URL= line (see .dev.vars.example).`);
  }
  const url = parseEnv(text).DATABASE_URL;
  if (!url || url.includes("USER:PASSWORD")) {
    throw new Error(`Set DATABASE_URL in ${envFile} to your Neon branch's connection string.`);
  }
  return url;
}

async function main(): Promise<void> {
  const envFile = process.argv[2] ?? ".dev.vars";
  const url = connectionStringFrom(envFile);
  // Show which database without printing the password.
  const { host, pathname } = new URL(url);
  console.log(`Migrating ${host}${pathname} (from ${envFile})`);

  const { applied, skipped } = await withDb(url, (db) => applyMigrations(db, readMigrations()));
  for (const name of skipped) console.log(`  already applied  ${name}`);
  for (const name of applied) console.log(`  applied          ${name}`);
  console.log(applied.length ? `Done: ${applied.length} migration(s) applied.` : "Nothing to apply: the database is up to date.");
}

// Run only when started as a script, not when the test config imports readMigrations.
if (import.meta.filename === process.argv[1]) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
