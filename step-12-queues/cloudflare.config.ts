import { bindings, defineConfig, exports, triggers } from "cf/config";

// Step 12's Worker, configured for the Cloudflare CLI (cf) and built by
// Cloudflare's Vite plugin (vite.config.ts). Copied from step 11 (which came
// from step 10, converted from step 8's wrangler.jsonc with `cf migrate`).
export default defineConfig({
	// Your own Cloudflare account, so cf deploys here without asking.
	accountId: "bd37daaeb659f8f157bc7b1eda7a801b",
	worker: {
		name: "learn-mcp-step-12",
		// Node.js compatibility is on by default for dates from 2026-08-04,
		// so there is no nodejs_compat flag. pg relies on it (and on TCP sockets).
		compatibilityDate: "2026-12-19",
		entrypoint: "src/index.ts",
		// Serve the Worker at learn-mcp-step-12.<you>.workers.dev: the URL the
		// connectors use and the one BETTER_AUTH_URL names.
		workersDev: true,
		// No per-version preview URLs. They would be extra public addresses with the
		// same data, and sign-in can't work on them anyway, because the OAuth issuer
		// and /mcp resource are tied to BETTER_AUTH_URL.
		previewUrls: false,
		observability: {
			enabled: true,
		},
		// The Durable Object classes this Worker exports (step 11), keyed by the
		// class name exported from src/index.ts. UserState is one object per
		// signed-in user per company (src/state/user-state.ts), with its own
		// SQLite storage, the backend Cloudflare recommends for new classes.
		// A Worker calls its OWN class through its exports (`exports` from
		// "cloudflare:workers", or ctx.exports), so there is no env binding for
		// it: bindings.durableObject() is only for a class in another Worker.
		// Removing or renaming a class later is an entry here too
		// (state: "deleted" or "renamed"), never just deleting the line,
		// because that would throw away every user's stored state.
		exports: {
			UserState: exports.durableObject({ storage: "sqlite" }),
		},
		env: {
			// Public settings. BETTER_AUTH_URL is this Worker's own address: Better Auth
			// builds the issuer, the OAuth endpoints and the /mcp resource URL from it.
			// .dev.vars overrides it with the local address for `npm run dev`.
			// Secrets are never here (see .dev.vars.example):
			// - BETTER_AUTH_SECRET signs sessions and the sign-in pages' OAuth query.
			// There is no DATABASE_URL: the Worker reaches Neon only through
			// the HYPERDRIVE bindings below.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-12.usamahussain2.workers.dev"),
			// Declared, never valued here: the deployed value is set with
			// `cf workers secrets update BETTER_AUTH_SECRET` (you run it, in your own
			// terminal), the local one comes from .dev.vars, and the tests set their own.
			BETTER_AUTH_SECRET: bindings.secret(),

			// The rate limit for write tools (step 11, src/state/rate-limit.ts): at
			// most this many calls of tools that change something, per signed-in
			// user per company, in any rolling minute. Counted in the user's
			// UserState Durable Object. The tests raise it (vitest.config.ts) so
			// their many writes aren't refused; test/state/rate-limit.test.ts
			// checks the limit itself.
			WRITE_CALLS_PER_MINUTE: bindings.text("20"),

			// Better Auth's own database: users, sessions, OAuth clients, companies and
			// members. Auth data only: business data lives in Neon Postgres.
			// Step 12's own database (learn-mcp-step-12-auth), never shared with another step.
			// Better Auth's generated SQL is in migrations/, applied with
			// `cf d1 migrations apply <database-id> --dir migrations` (npm run db:migrate:local / :remote).
			DB: bindings.d1({
				name: "learn-mcp-step-12-auth",
				id: "596d335a-3c86-401e-a7f7-80f58742342f",
			}),

			// Neon, through Hyperdrive. Step 12 has its OWN Neon branch (step-12,
			// made from step-10, the branch step 11 shared with step 10) and its own
			// Hyperdrive configs (learn-mcp-step-12 and learn-mcp-step-12-dedicated-1),
			// because step 12 adds a Neon migration (the imports tables). Steps 10 and
			// 11 keep working on step-10 while they are graded.
			//
			// Hyperdrive keeps a pool
			// of warm connections to the step-12 branch near the database, so each
			// request's new pg Client skips the TCP, TLS and Postgres sign-in round trips
			// to Neon. It signs in as stockroom_connector (db/migrations/0005), the
			// least-privilege role with no BYPASSRLS, never as the owner. Query caching is
			// OFF for this config (created with --caching-disabled): a cache keyed on the
			// SQL text can't see which company a transaction set, so it could hand one
			// company another's rows. See NOTES.md.
			//
			// There is no local connection string here, because it would hold a password.
			// For `npm run dev`, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in the git-ignored .env to the connector's string for the step-12-dev branch
			// (see .dev.vars.example). Tests set it themselves (vitest.config.ts).
			HYPERDRIVE: bindings.hyperdrive({
				id: "e30a06e0d8f642a6859260eee2be7eb8",
			}),

			// The first DEDICATED tenant database (TENANCY.md): a company on the
			// dedicated tier, such as the large retailer, has its own Neon database
			// (stockroom_dedicated_1 on the step-12 branch), reached through step 12's
			// Hyperdrive config learn-mcp-step-12-dedicated-1, also with caching off
			// and also signed in as stockroom_connector. The tenants table names this
			// binding for that company; the router (src/db/router.ts) opens only
			// bindings listed in src/db/bindings.ts. Tools never use it directly.
			// For `npm run dev`, set
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 in .env.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "731136664a3d41c29941f099292c2d89",
			}),

			// Workers KV, for small read-mostly copies of per-company data that may be
			// up to a minute stale: for now, each company's settings
			// (src/settings/settings.ts). Every key starts with the company
			// (org:<orgId>:...), built by tenantKey in src/tenant/names.ts. Step 12's own
			// namespace (learn-mcp-step-12-cache), never shared with another step.
			TENANT_CACHE: bindings.kv({
				id: "afeb68ba1de84342a729a15302277e84",
			}),

			// Workers AI, for embeddings: src/retrieval/embed.ts calls @cf/baai/bge-m3
			// through this binding to turn a question or a new policy rule into 1,024
			// numbers. The binding always runs on Cloudflare, even under `npm run dev`
			// (which needs cf to be signed in). The tests never call it: they set
			// EMBEDDINGS=test and turn remote bindings off (vitest.config.ts).
			AI: bindings.ai({
				dev: {
					remote: true,
				},
			}),

			// Cloudflare Queues (step 12): the producer side. bulk_import_orders
			// sends the CSV's rows here in messages of up to 50 rows, each wrapped
			// in the step 7 tenant envelope, with env.ORDER_IMPORTS.sendBatch().
			// The step number in the name keeps later steps, which copy this
			// config, from taking this step's messages (a queue has ONE consumer).
			ORDER_IMPORTS: bindings.queue({ name: "learn-mcp-step-12-order-imports" }),
		},
		// The consumer side: this same Worker's queue() handler receives the
		// messages in the background.
		triggers: [
			triggers.queue({
				name: "learn-mcp-step-12-order-imports",
				// Up to 10 messages (500 rows) per call: short database work, far
				// inside the Worker's time limits. The maximum is 100.
				maxBatchSize: 10,
				// Wait at most 5 seconds to fill a batch, so a small import doesn't sit.
				maxBatchTimeout: 5,
				// Three more tries for a passing failure (a Neon timeout, a 429).
				// Bad rows are recorded as failed instead and never retried.
				maxRetries: 3,
				// 30 seconds between tries, so a waking or busy database can recover.
				retryDelay: 30,
				// At most 5 consumer calls at once, so a big import can't open
				// too many Neon connections at the same time.
				maxConcurrency: 5,
				// After the retries, a message goes here instead of being deleted.
				deadLetterQueue: "learn-mcp-step-12-order-imports-dlq",
			}),
			// The dead-letter queue's consumer marks a given-up message's rows
			// failed, so the import still finishes. A DLQ with no consumer keeps
			// messages for four days, then deletes them. It has no DLQ of its own,
			// so its handler must almost never throw.
			triggers.queue({
				name: "learn-mcp-step-12-order-imports-dlq",
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
		],
	},
});
