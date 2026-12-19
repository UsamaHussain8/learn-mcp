import { applyD1Migrations, env } from "cloudflare:test";

// Creates Better Auth's tables in the test D1 database before the tests run.
// applyD1Migrations skips migrations that are already applied.
await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
