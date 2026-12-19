import type { Db } from "./client";

// The migration runner's logic. scripts/migrate.ts reads the SQL files and
// calls this from Node; the tests call it inside the Workers runtime. It only
// needs something that can run a query, so both can share it.
//
// The rules (book lesson 19.6):
// - Migrations are numbered SQL files (0001_name.sql, 0002_name.sql, ...) and
//   run in that order, each exactly once.
// - schema_migrations records which ones ran, with a checksum of the file.
// - Each file runs in its own transaction: it applies completely or not at all.
// - A file that already ran must never change. If its checksum differs, the
//   runner stops: write a new migration instead of editing an old one.

export type Migration = { name: string; sql: string };
export type MigrationResult = { applied: string[]; skipped: string[] };

const NAME = /^\d{4}_[a-z0-9_]+\.sql$/;

// An arbitrary but fixed number. pg_advisory_xact_lock makes a second runner
// started at the same moment wait instead of applying the same file twice.
const LOCK_ID = 5_0505;

export class MigrationError extends Error {}

// Sorts and checks the files: names must look like 0001_create_things.sql and
// numbers must be unique, so the order is never ambiguous.
export function orderMigrations(migrations: Migration[]): Migration[] {
  const seen = new Map<string, string>();
  for (const m of migrations) {
    if (!NAME.test(m.name)) {
      throw new MigrationError(`${m.name}: migration files must be named like 0001_create_customers.sql`);
    }
    const number = m.name.slice(0, 4);
    const other = seen.get(number);
    if (other) throw new MigrationError(`${other} and ${m.name} have the same number ${number}`);
    seen.set(number, m.name);
  }
  return [...migrations].sort((a, b) => a.name.localeCompare(b.name));
}

// SHA-256 of the file, so an edited migration is caught. Web Crypto works in
// both Node and the Workers runtime.
async function checksum(sql: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(sql));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function applyMigrations(db: Db, migrations: Migration[]): Promise<MigrationResult> {
  const ordered = orderMigrations(migrations);

  // The runner's own table: one row per migration that has run.
  // name is the primary key, so the same file can never be recorded twice.
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       text        PRIMARY KEY,
      checksum   text        NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);

  const result: MigrationResult = { applied: [], skipped: [] };
  for (const m of ordered) {
    const sum = await checksum(m.sql);
    await db.query("BEGIN");
    try {
      // Held until COMMIT or ROLLBACK.
      await db.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
      const done = await db.query<{ checksum: string }>("SELECT checksum FROM schema_migrations WHERE name = $1", [m.name]);
      const ran = done.rows[0];
      if (ran) {
        await db.query("ROLLBACK");
        if (ran.checksum !== sum) {
          throw new MigrationError(
            `${m.name} has changed since it ran. Never edit a migration that has run: put the change in a new, higher-numbered file.`,
          );
        }
        result.skipped.push(m.name);
        continue;
      }
      await db.query(m.sql);
      await db.query("INSERT INTO schema_migrations (name, checksum) VALUES ($1, $2)", [m.name, sum]);
      await db.query("COMMIT");
      result.applied.push(m.name);
    } catch (err) {
      // Undo this file completely. Earlier files stay applied and recorded.
      await db.query("ROLLBACK").catch(() => {});
      if (err instanceof MigrationError) throw err;
      throw new MigrationError(`${m.name} failed and was rolled back: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return result;
}
