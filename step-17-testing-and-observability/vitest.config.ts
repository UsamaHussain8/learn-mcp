import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";
import { readMigrations } from "./scripts/migrate.ts";
import { applyMigrations } from "./src/db/migrations.ts";
import { connectorUrl, connectWithRetry, createTestDatabases, sameRoleOn } from "./test/database.ts";

// Runs the tests inside workerd (the real Workers runtime), loading the Worker
// from cloudflare.config.ts so tests exercise exactly what we deploy.
export default defineConfig(async () => {
  // Better Auth's D1 tables, read here in Node and applied inside the Workers
  // runtime by test/apply-migrations.ts, so every test run starts from the schema.
  const d1Migrations = await readD1Migrations("./migrations");

  // Real Postgres databases for this run only (on a Neon branch or a local
  // server, see .dev.vars.example): the shared tenant database and one
  // dedicated one, both migrated with the same runner and the same
  // db/migrations files as `npm run db:migrate:all:step-17`, as the owner.
  // test/global-setup.ts deletes them when the run ends.
  const { shared: ownerUrl, dedicated: dedicatedOwnerUrl } = await createTestDatabases();
  let workerUrl: string;
  for (const url of [ownerUrl, dedicatedOwnerUrl]) {
    const client = await connectWithRetry(url);
    try {
      await applyMigrations(client, readMigrations());
    } finally {
      await client.end();
    }
  }
  const client = await connectWithRetry(ownerUrl);
  try {
    workerUrl = await connectorUrl(client, ownerUrl);
  } finally {
    await client.end();
  }

  // The Worker's HYPERDRIVE bindings sign in as stockroom_connector, as in
  // production. The runtime reads these variables for a Hyperdrive binding with
  // no localConnectionString; locally there is no pool or cache, just the string.
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE = workerUrl;
  process.env.CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 = sameRoleOn(workerUrl, dedicatedOwnerUrl);

  return {
    plugins: [
      cloudflareTest({
        // Read the Worker, its bindings and compatibility date from cloudflare.config.ts.
        config: true,
        // No remote bindings: the AI binding (and anything else that only runs
        // on Cloudflare) is never reached, so the tests need no network to
        // Cloudflare and no sign-in, locally or in CI.
        remoteBindings: false,
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: d1Migrations,
            // Test-only values: the tests call the Worker at https://example.com.
            BETTER_AUTH_URL: "https://example.com",
            BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-characters-long",
            CONFIRMATION_KEY: "test-only-confirmation-key-at-least-32-characters",
            // Embed with the deterministic test embedder (test-lexicon-v1),
            // never the AI binding: no network, the same numbers every run.
            EMBEDDINGS: "test",
            // The rate limits (20, 30 and 120 a minute when deployed) raised for
            // the tests, which make many calls as one user in a few seconds.
            // test/state/rate-limit.test.ts fills a user's count to this
            // limit to test the refusal.
            WRITE_CALLS_PER_MINUTE: "1000",
            SEARCH_CALLS_PER_MINUTE: "1000",
            REQUESTS_PER_MINUTE: "3000",
            // Test-only: the owner's string, for tests that must act as the
            // owner (the migration runner, seeding). The Worker's code never reads it.
            TEST_OWNER_DATABASE_URL: ownerUrl,
            // The same, for the dedicated tenant database.
            TEST_OWNER_DEDICATED_DATABASE_URL: dedicatedOwnerUrl,
          },
        },
      }),
    ],
    resolve: {
      // The same alias as vite.config.ts: one copy of Zod for Better Auth's "zod/v4" and our "zod".
      alias: { "zod/v4": "zod" },
    },
    test: {
      globalSetup: ["./test/global-setup.ts"],
      setupFiles: ["./test/apply-migrations.ts"],
      // Vitest's defaults (5 s a test, 10 s a hook) assume everything is local.
      // These tests talk to a real Postgres, often a Neon branch in another
      // region: every request opens a new TLS connection (several round trips)
      // before its first query, and a new branch's compute may still be waking
      // up. These limits leave room for that while still catching a hang.
      // Step 12 raised them from 30 s and 60 s: the longest tests (the
      // cross-tenant suite, search on both tiers) make dozens of calls in a
      // row and ran just past 30 s against a distant, busy test branch.
      // Step 17 raised the test limit from 90 s: two tests that make many calls
      // took 111 s and 118 s on a slow connection, and passed.
      testTimeout: 240_000,
      hookTimeout: 120_000,
      // At most 4 test files at once. Each file opens its own Postgres
      // connections to the same small test-branch compute, and with one file
      // per CPU core they queued behind each other until tests timed out.
      maxWorkers: 4,
    },
  };
});
