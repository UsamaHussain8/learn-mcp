import { bindings, defineConfig } from "cf/config";

// Step 10's Worker, configured for the Cloudflare CLI (cf) and built by
// Cloudflare's Vite plugin (vite.config.ts). Converted from step 8's
// wrangler.jsonc with `cf migrate`; the comments below came across with it.
export default defineConfig({
	// Your own Cloudflare account, so cf deploys here without asking.
	accountId: "83f74695f68b4adc525864cf42578542",
	worker: {
		name: "learn-mcp-step-10",
		// Node.js compatibility is on by default for dates from 2026-08-04,
		// so there is no nodejs_compat flag. pg relies on it (and on TCP sockets).
		compatibilityDate: "2026-12-11",
		entrypoint: "src/index.ts",
		// Serve the Worker at learn-mcp-step-10.<you>.workers.dev: the URL the
		// connectors use and the one BETTER_AUTH_URL names.
		workersDev: true,
		// No per-version preview URLs. They would be extra public addresses with the
		// same data, and sign-in can't work on them anyway, because the OAuth issuer
		// and /mcp resource are tied to BETTER_AUTH_URL.
		previewUrls: false,
		observability: {
			enabled: true,
		},
		env: {
			// Public settings. BETTER_AUTH_URL is this Worker's own address: Better Auth
			// builds the issuer, the OAuth endpoints and the /mcp resource URL from it.
			// .dev.vars overrides it with the local address for `npm run dev`.
			// Secrets are never here (see .dev.vars.example):
			// - BETTER_AUTH_SECRET signs sessions and the sign-in pages' OAuth query.
			// There is no DATABASE_URL: the Worker reaches Neon only through
			// the HYPERDRIVE bindings below.
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-10.usamahussain.workers.dev"),
			// Declared, never valued here: the deployed value is set with
			// `cf workers secrets update BETTER_AUTH_SECRET` (you run it, in your own
			// terminal), the local one comes from .dev.vars, and the tests set their own.
			BETTER_AUTH_SECRET: bindings.secret(),

			// Better Auth's own database: users, sessions, OAuth clients, companies and
			// members. Auth data only: business data lives in Neon Postgres.
			// Step 10's own database (learn-mcp-step-10-auth), never shared with another step.
			// Better Auth's generated SQL is in migrations/, applied with
			// `cf d1 migrations apply <database-id> --dir migrations` (npm run db:migrate:local / :remote).
			DB: bindings.d1({
				name: "learn-mcp-step-10-auth",
				id: "9b185b03-12fe-4cc7-b343-a1dc0b7597d9",
			}),

			// Neon, through Hyperdrive (config learn-mcp-step-10). Hyperdrive keeps a pool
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
				id: "30612e0c929a42de85686240eed25f5b",
			}),

			// The first DEDICATED tenant database (TENANCY.md): a company on the
			// dedicated tier, such as the large retailer, has its own Neon database
			// (stockroom_dedicated_1 on the step-10 branch), reached through its own
			// Hyperdrive config learn-mcp-step-10-dedicated-1, also with caching off
			// and also signed in as stockroom_connector. The tenants table names this
			// binding for that company; the router (src/db/router.ts) opens only
			// bindings listed in src/db/bindings.ts. Tools never use it directly.
			// For `npm run dev`, set
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 in .env.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "da7d3bb14a584617b01662e657e2f9d8",
			}),

			// Workers KV, for small read-mostly copies of per-company data that may be
			// up to a minute stale: for now, each company's settings
			// (src/settings/settings.ts). Every key starts with the company
			// (org:<orgId>:...), built by tenantKey in src/tenant/names.ts. Step 10's own
			// namespace (learn-mcp-step-10-cache), never shared with another step.
			TENANT_CACHE: bindings.kv({
				id: "48a8eecc479d4ff0aa59949453235321",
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
