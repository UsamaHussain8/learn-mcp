import { bindings, defineConfig, exports, triggers } from "cf/config";

// Step 17's Worker, configured for the Cloudflare CLI (cf) and built by
// Cloudflare's Vite plugin (vite.config.ts). Copied from step 16.
//
// Step 17 has its own resources, never step 16's, so step 16 keeps working
// while it is graded: its own D1 database, KV namespace, Hyperdrive configs
// (pointing at the step-17 Neon branch), queues and Workflow.

const WORKER = "learn-mcp-step-17";

export default defineConfig(() => {
	// The queues carry the Worker's name, so this step never takes another step's
	// messages (a queue has ONE consumer), and a later step never takes these.
	const importQueue = `${WORKER}-order-imports`;
	const deadLetterQueue = `${importQueue}-dlq`;
	// This step's own pair: events going out to subscribers (src/events/publish.ts).
	const eventsQueue = `${WORKER}-events`;
	const eventsDeadLetterQueue = `${eventsQueue}-dlq`;
	return {
	// Your own Cloudflare account, so cf deploys here without asking.
	accountId: "1da881599648d3db5b6b57aba0b1dd05",
	worker: {
		name: WORKER,
		// Node.js compatibility is on by default for dates from 2026-08-04,
		// so there is no nodejs_compat flag. pg relies on it (and on TCP sockets).
		// 2026-12-22, not the day of this copy: the installed local runtime (workerd)
		// knows no later date, so tests and `npm run dev` would refuse to start.
		compatibilityDate: "2026-12-22",
		entrypoint: "src/index.ts",
		// Serve the Worker at learn-mcp-step-17.<you>.workers.dev: the URL the
		// connectors use and the one BETTER_AUTH_URL names.
		workersDev: true,
		// No per-version preview URLs. They would be extra public addresses with the
		// same data, and sign-in can't work on them anyway, because the OAuth issuer
		// and /mcp resource are tied to BETTER_AUTH_URL.
		previewUrls: false,
		// Logs and traces (step 17). OBSERVABILITY.md says where to look.
		observability: {
			enabled: true,
			// The sign-in pages carry the app's sign-in values in the address (state,
			// signature, ...). Cloudflare hides the ones it recognises, but in our
			// logs some state values were kept. This drops everything after the "?".
			redactQueryString: true,
			// Every request is kept (1 = all). That suits this server's traffic: a
			// report of one failed call can always be found. A busy one would lower
			// the traces first, because a trace is many times larger than a log line.
			logs: { enabled: true, invocationLogs: true, headSamplingRate: 1 },
			// Separate from logs: "enabled" above does not turn traces on.
			traces: { enabled: true, headSamplingRate: 1 },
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
			// The generate_sales_report Workflow (step 13, src/reports/workflow.ts),
			// keyed by its class name. `name` is the Workflow's identity in the
			// account: it must be unique, so it carries the step's Worker name,
			// and earlier or later steps never share this step's runs. The tools
			// start and check runs through the SALES_REPORTS binding below.
			SalesReportWorkflow: exports.workflow({
				name: `${WORKER}-sales-report`,
				// One run reads at most 200 pages plus 3 other steps
				// (src/reports/params.ts), far inside the free plan's 1,024 steps,
				// so the default step limit is kept.
				// Keep finished runs for 3 days (the free plan's default), so the
				// status tool can still read a run's outcome after it ends.
				defaultRetention: { successRetention: "3 days", errorRetention: "3 days" },
			}),
		},
		env: {
			// Public settings. BETTER_AUTH_URL is this Worker's own address: Better Auth
			// builds the issuer, the OAuth endpoints and the /mcp resource URL from it.
			// .dev.vars overrides it with the local address for `npm run dev`.
			// Secrets are never here (see .dev.vars.example):
			// - BETTER_AUTH_SECRET signs sessions and the sign-in pages' OAuth query.
			// - CONFIRMATION_KEY seals confirmations.
			// There is no DATABASE_URL: the Worker reaches Neon only through
			// the HYPERDRIVE bindings below.
			BETTER_AUTH_URL: bindings.text(`https://${WORKER}.usamahussain3.workers.dev`),
			// Declared, never valued here: the deployed value is set with
			// `cf workers secrets update BETTER_AUTH_SECRET` (you run it, in your own
			// terminal), the local one comes from .dev.vars, and the tests set their own.
			BETTER_AUTH_SECRET: bindings.secret(),
			// Seals the confirmations of tools that can't be undone (step 16,
			// src/confirm/confirm.ts). Its own key, at least 32 characters, so
			// replacing it only makes people confirm again and signs nobody out.
			CONFIRMATION_KEY: bindings.secret(),

			// The rate limits (src/state/rate-limit.ts), per signed-in user per
			// company, in any rolling minute: calls of tools that change something,
			// searches (each is a paid call to Workers AI), and requests of any kind.
			// Counted in the user's UserState Durable Object. The tests raise them
			// (vitest.config.ts) so their many calls aren't refused;
			// test/state/rate-limit.test.ts checks the limits themselves.
			// Sign-in has its own limits, per address: src/auth/options.ts.
			WRITE_CALLS_PER_MINUTE: bindings.text("20"),
			SEARCH_CALLS_PER_MINUTE: bindings.text("30"),
			REQUESTS_PER_MINUTE: bindings.text("120"),

			// Better Auth's own database: users, sessions, OAuth clients, companies and
			// members. Auth data only: business data lives in Neon Postgres.
			// Step 17's own database (learn-mcp-step-17-auth), never shared with another step.
			// Better Auth's generated SQL is in migrations/, applied with
			// `cf d1 migrations apply <database-id> --dir migrations` (npm run db:migrate:local / :remote).
			DB: bindings.d1({
				name: "learn-mcp-step-17-auth",
				id: "359db1e9-f04c-4e16-9e66-9f11b117e36b",
			}),

			// Neon, through Hyperdrive. Step 17 has its OWN Neon branch (step-17,
			// made from step-16) and its own Hyperdrive configs (learn-mcp-step-17
			// and learn-mcp-step-17-dedicated), so a step 17 migration
			// never breaks step 16 while it is graded.
			//
			// Hyperdrive keeps a pool
			// of warm connections to the step-17 branch near the database, so each
			// request's new pg Client skips the TCP, TLS and Postgres sign-in round trips
			// to Neon. It signs in as stockroom_connector (db/migrations/0005), the
			// least-privilege role with no BYPASSRLS, never as the owner. Query caching is
			// OFF for this config (created with --caching-disabled): a cache keyed on the
			// SQL text can't see which company a transaction set, so it could hand one
			// company another's rows. See NOTES.md.
			//
			// There is no local connection string here, because it would hold a password.
			// For `npm run dev`, set CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE
			// in the git-ignored .env to the connector's string for the step-17 branch
			// (see .dev.vars.example). Tests set it themselves (vitest.config.ts).
			HYPERDRIVE: bindings.hyperdrive({
				id: "72456fc7849b4f229001ce44c917c150",
			}),

			// The first DEDICATED tenant database (TENANCY.md): a company on the
			// dedicated tier, such as the large retailer, has its own Neon database
			// (stockroom_dedicated_1 on the step-17 branch), reached through step 17's
			// Hyperdrive config learn-mcp-step-17-dedicated, also with caching off
			// and also signed in as stockroom_connector. The tenants table names this
			// binding for that company; the router (src/db/router.ts) opens only
			// bindings listed in src/db/bindings.ts. Tools never use it directly.
			// For `npm run dev`, set
			// CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE_DEDICATED_1 in .env.
			HYPERDRIVE_DEDICATED_1: bindings.hyperdrive({
				id: "d8c5041976e24019a37e457c41770cbc",
			}),

			// Workers KV, for small read-mostly copies of per-company data that may be
			// up to a minute stale: for now, each company's settings
			// (src/settings/settings.ts). Every key starts with the company
			// (org:<orgId>:...), built by tenantKey in src/tenant/names.ts. Step 17's own
			// namespace (learn-mcp-step-17-cache), never shared with another step.
			TENANT_CACHE: bindings.kv({
				id: "5fd3c516c78e420c961b7fb7201dccf9",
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

			// The generate_sales_report Workflow (step 13), declared under
			// `exports` above. start_sales_report creates runs with
			// env.SALES_REPORTS.create() and get_report_status reads them with
			// env.SALES_REPORTS.get(). Cloudflare's config types say a Worker can
			// also reach its own Workflow through ctx.exports without a binding
			// (as it does UserState); the step asks for a binding, so here it is,
			// pointing at this same Worker's export.
			SALES_REPORTS: bindings.workflow({
				name: `${WORKER}-sales-report`,
				worker: WORKER,
				exportName: "SalesReportWorkflow",
			}),

			// Cloudflare Queues (step 12): the producer side. bulk_import_orders
			// sends the CSV's rows here in messages of up to 50 rows, each wrapped
			// in the step 7 tenant envelope, with env.ORDER_IMPORTS.sendBatch().
			// The step number in the name keeps later steps, which copy this
			// config, from taking this step's messages (a queue has ONE consumer).
			ORDER_IMPORTS: bindings.queue({ name: importQueue }),
			// The consumer's queue names, so queue() in src/index.ts can tell a
			// batch from the import queue from one from its dead-letter queue.
			ORDER_IMPORTS_QUEUE: bindings.text(importQueue),
			ORDER_IMPORTS_DLQ: bindings.text(deadLetterQueue),

			// Events (step 15): after an order is saved with its events, a small
			// message here says "this company has events to send". The consumer
			// adds one message per subscriber. IDs only, never what an event says.
			EVENTS: bindings.queue({ name: eventsQueue }),
			EVENTS_QUEUE: bindings.text(eventsQueue),
			EVENTS_DLQ: bindings.text(eventsDeadLetterQueue),
		},
		// The consumer side: this same Worker's queue() handler receives the
		// messages in the background.
		triggers: [
			triggers.queue({
				name: importQueue,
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
				deadLetterQueue: deadLetterQueue,
			}),
			// The dead-letter queue's consumer marks a given-up message's rows
			// failed, so the import still finishes. A DLQ with no consumer keeps
			// messages for four days, then deletes them. It has no DLQ of its own,
			// so its handler must almost never throw.
			triggers.queue({
				name: deadLetterQueue,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
			triggers.queue({
				name: eventsQueue,
				// Five messages a call, handled side by side. Each has at most one
				// connection open at a time, and a Worker may have six.
				maxBatchSize: 5,
				// An event is news: wait only a second to fill a batch.
				maxBatchTimeout: 1,
				// Four more tries, after 30, 90, 240 and 420 seconds (about 13
				// minutes). The delays are set per message in src/events/publish.ts.
				maxRetries: 4,
				maxConcurrency: 5,
				deadLetterQueue: eventsDeadLetterQueue,
			}),
			triggers.queue({
				name: eventsDeadLetterQueue,
				maxBatchSize: 10,
				maxBatchTimeout: 5,
				maxRetries: 3,
			}),
			// The safety net for events whose queue message was lost. Hourly, not
			// every few minutes, so Neon's compute can sleep in between.
			triggers.scheduled({ schedule: "17 * * * *" }),
		],
	},
};
});
