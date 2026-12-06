import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Runs the tests inside workerd (the real Workers runtime), loading the Worker
// from wrangler.jsonc so tests exercise exactly what we deploy.
export default defineConfig(async () => {
  // Better Auth's D1 tables, read here in Node and applied inside the Workers
  // runtime by test/apply-migrations.ts, so every test run starts from the schema.
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            // Test-only values: the tests call the Worker at https://example.com.
            BETTER_AUTH_URL: "https://example.com",
            BETTER_AUTH_SECRET: "test-only-secret-that-is-at-least-32-characters-long",
          },
        },
      }),
    ],
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
