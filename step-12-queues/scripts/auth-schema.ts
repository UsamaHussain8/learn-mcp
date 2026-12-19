// Used only by the Better Auth CLI (`npm run auth:generate`) to work out which
// tables our plugins need. The CLI runs in Node and can't reach D1, so it gets
// the same options as the Worker, with an empty in-memory SQLite database (the
// same SQL dialect as D1) and placeholder values. It writes SQL that
// `cf d1 migrations apply <database-id> --dir migrations` then runs against D1.
import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "../src/auth/options";

export const auth = betterAuth(
  buildAuthOptions({
    // Not a D1Database, but Better Auth accepts both; the options only pass it through.
    db: new DatabaseSync(":memory:") as unknown as D1Database,
    secret: "schema-generation-only-not-a-real-secret-0000",
    baseURL: "https://example.com",
  }),
);
