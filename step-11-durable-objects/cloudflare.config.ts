import { bindings, defineConfig, exports } from "cf/config";

// Step 11's Worker, configured for the Cloudflare CLI (cf) and built by
// Cloudflare's Vite plugin (vite.config.ts). Copied from step 10, which was
// converted from step 8's wrangler.jsonc with `cf migrate`.
export default defineConfig({
	// Your own Cloudflare account, so cf deploys here without asking.
	accountId: "bd37daaeb659f8f157bc7b1eda7a801b",
	worker: {
		name: "learn-mcp-step-11",
		// Node.js compatibility is on by default for dates from 2026-08-04,
		// so there is no nodejs_compat flag. pg relies on it (and on TCP sockets).
		compatibilityDate: "2026-12-17",
		entrypoint: "src/index.ts",
		// Serve the Worker at learn-mcp-step-11.<you>.workers.dev: the URL the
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
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-11.usamahussain2.workers.dev"),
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
			// Step 11's own database (learn-mcp-step-11-auth), never shared with another step.
			// Better Auth's generated SQL is in migrations/, applied with
			// `cf d1 migrations apply <database-id> --dir migrations` (npm run db:migrate:local / :remote).
			DB: bindings.d1({
				name: "learn-mcp-step-11-auth",
				id: "10c9bbdd-fa1a-4a25-9639-1da9cf56aec5",
			}),

			// Neon, through Hyperdrive. Step 11 REUSES step 10's Neon branch and its
			// Hyperdrive configs (learn-mcp-step-10 and learn-mcp-step-10-dedicated-1):
			// it adds no Neon migration, because drafts and rate limits live in the
			// UserState Durable Object, not in Postgres. Orders submitted from step 11
			// therefore also appear in step 10's data. If a later change to this step
			// needs a Neon migration, give it its own step-11 branch and Hyperdrive
			// configs first, so step 10 keeps working while it is graded.
			//
			// Hyperdrive keeps a pool
			// of warm connections to the step-10 branch near the database, so each
			// request's new pg Client skips the TCP, TLS and Postgres sign-in round trips
			// to Neon. It signs in as stockroom_connector (db/migrations/0005), the
			// least-privilege role with no BYPASSRLS, never as the owner. Query caching is
			// OFF for this config (created with --caching-disabled): a cache keyed on the
			// SQL text can't see which company a transaction set, so it could hand one
			// company another's rows. See NOTES.md.
			//
			// There is no local connection string here, because it would hold a password.
			// For `npm run dev`, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in the git-ignored .env to the connector's string for the step-10-dev branch
			// (see .dev.vars.example). Tests set it themselves (vitest.config.ts).
			HYPERDRIVE: bindings.hyperdrive({
				id: "3a75f88e776a47fbb0b2d0c4e0f7f89c",
			}),

			// The first DEDICATED tenant database (TENANCY.md): a company on the
			// dedicated tier, such as the large retailer, has its own Neon database
			// (stockroom_dedicated_1 on the step-10 branch), reached through step 10's
			// Hyperdrive config learn-mcp-step-10-dedicated-1, also with caching off
			// and also signed in as stockroom_connector. The tenants table names this
			// binding for that company; the router (src/db/router.ts) opens only
			// bindings listed in src/db/bindings.ts. Tools never use it directly.
			// For `npm run dev`, set
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 in .env.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "e9a69798e9244bc9ace559c4d763f375",
			}),

			// Workers KV, for small read-mostly copies of per-company data that may be
			// up to a minute stale: for now, each company's settings
			// (src/settings/settings.ts). Every key starts with the company
			// (org:<orgId>:...), built by tenantKey in src/tenant/names.ts. Step 11's own
			// namespace (learn-mcp-step-11-cache), never shared with another step.
			TENANT_CACHE: bindings.kv({
				id: "ff2503a4eac94a10be2537c5b6301345",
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
		},
	},
});
