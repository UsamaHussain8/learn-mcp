import type { D1Migration } from "cloudflare:test";

// Bindings that exist only in tests (see vitest.config.ts).
declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
      // The test branch owner's string (vitest.config.ts). The Worker itself uses HYPERDRIVE.
      TEST_OWNER_DATABASE_URL: string;
      // The same, for the dedicated tenant database (HYPERDRIVE_DEDICATED_1).
      TEST_OWNER_DEDICATED_DATABASE_URL: string;
      // "test" selects the test embedder instead of the AI binding (src/retrieval/embed.ts).
      EMBEDDINGS: "test";
    }
  }
}
