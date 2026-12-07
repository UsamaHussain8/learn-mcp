import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrations } from "./scripts/migrate.ts";
import { applyMigrations } from "./src/db/migrations.ts";
import { connectWithRetry, createTestDatabase } from "./test/database.ts";

// Runs the tests inside workerd (the real Workers runtime), loading the Worker
// from wrangler.jsonc so tests exercise exactly what we deploy.
export default defineConfig(async () => {
  // Better Auth's D1 tables, read here in Node and applied inside the Workers
  // runtime by test/apply-migrations.ts, so every test run starts from the schema.
  const d1Migrations = await readD1Migrations("./migrations");

  // A real Postgres database for this run only (a Neon branch or a local
  // database, see .dev.vars.example), migrated with the same runner and the
  // same db/migrations files as `npm run db:migrate`. test/global-setup.ts
  // deletes it when the run ends.
  const databaseUrl = await createTestDatabase();
  const client = await connectWithRetry(databaseUrl);
  try {
    await applyMigrations(client, readMigrations());
  } finally {
    await client.end();
  }

  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: d1Migrations,
            // Test-only values: the tests call the Worker at https://example.com.
            BETTER_AUTH_URL: "https://example.com",
            BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-characters-long",
            // The Worker's DATABASE_URL points at this run's own database.
            DATABASE_URL: databaseUrl,
          },
        },
      }),
    ],
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // Vitest's defaults (5 s a test, 10 s a hook) assume everything is local.
      // These tests talk to a real Postgres, often a Neon branch in another
      // region: every request opens a new TLS connection (several round trips)
      // before its first query, and a new branch's compute may still be waking
      // up. These limits leave room for that while still catching a hang.
      testTimeout: 30_000,
      hookTimeout: 60_000,
    },
  };
});
