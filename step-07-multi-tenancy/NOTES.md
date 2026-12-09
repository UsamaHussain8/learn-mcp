# Step 07 notes

Live `/mcp` URL: https://learn-mcp-step-07.usamahussain.workers.dev/mcp

## What this step is

Step 07 turns the server from "one company's sales assistant" into one deployment that serves many companies, each seeing only its own data. Stockroom sells to many small distributors on a shared plan and to one large retailer that wants its own database. Both run on the same Worker, call the same tools and must never see each other's rows, settings or members.

The decision record is `TENANCY.md`: the three isolation models compared, the choice, a map of every place the server touches company data, and the cross-tenant test results. These notes are the short version, plus how to set up, deploy and test the step.

## Why it matters

Every client an FDE builds for has many customers, and a leak between them ends the contract. An MCP server has an extra risk: the model reads text from users, documents and data, and any of that text can try to steer it. So the company can never come from anything the model sends. It comes only from the verified token, it is re-checked on every call, and the database refuses another company's rows even if a query forgets its filter.

## What I built

| Part | Where | What it does |
| --- | --- | --- |
| Tenant module | `src/tenant/tenant.ts` | Resolves `{ orgId, userId, role, tier, database }` once per request from the verified token. Checks membership and reads the role from D1 on every request, so removing or demoting someone takes effect on their next call. |
| Tenant helpers | `src/tenant/names.ts` | `tenantKey(ctx, ...parts)` gives `org:<orgId>:...` KV keys, `tenantObjectName(ctx)` gives Durable Object names, and `TenantEnvelope` carries `{ orgId, userId, requestId }` for later queues, Workflows, tasks and events. |
| Tenant router | `src/db/router.ts`, `src/db/for-tenant.ts`, `src/db/bindings.ts` | Reads the company's row in `tenants` and picks the Hyperdrive binding: `HYPERDRIVE` (shared) or `HYPERDRIVE_DEDICATED_1`. Every tool calls `forTenant(tenant, work)` and never knows which one it got. An unknown binding fails closed with a 503; it never falls back to shared. |
| Tenants table | `db/migrations/0007_tenants.sql` | `org_id`, `tier`, `database_binding`. A CHECK allows only a binding name (never a connection string), and only for the dedicated tier. The connector can read it but not change it. |
| Company settings | `db/migrations/0008_company_settings.sql`, `src/settings/settings.ts` | Currency, fiscal year start and sales threshold per company, in Neon under RLS, cached in KV under `org:<orgId>:settings` for 5 minutes and cleared on update. |
| Membership tools | `src/auth/members.ts`, `src/auth/pages.ts` | Invite and remove through Better Auth's database adapter, inside the tenant context. The invitee accepts on the server's `/accept-invitation` page, signed in with a verified email that matches the invitation. Removal also revokes the member's refresh tokens for that company. |
| Migrations for every tenant database | `scripts/migrate.ts` | `npm run db:migrate:all:step-07` applies the same numbered migrations to the shared database and then each dedicated one, and stops at the first failure. |
| Routing log | `src/index.ts` | One `tenant routed` line per request with the company, tier and binding name, so you can see which database a call reached. No connection strings and no business data. |

## Decisions and trade-offs

| Decision | Why | What it costs |
| --- | --- | --- |
| Shared tables with forced row-level security for most companies | Cheap per company, one migration run, and a query that forgets its `WHERE` still sees one company | Noisy neighbours share one compute; restoring one company is a filtered copy, not a point-in-time restore |
| A dedicated Neon database for an enterprise tier | Separate data, backups and load for a company with a written reason (compliance, residency, size) | One more Hyperdrive config, one more migration target, and drift if migrations aren't scripted |
| No schema per tenant | About as costly to run as a database per company, with weaker isolation and no per-company restore | — |
| The company comes only from the token; no switch-company tool | Nothing the model sends can change the company. To work elsewhere the user reconnects and picks the company | One extra sign-in to switch |
| Membership and role read from D1 on every request | A removed or demoted user loses rights on the next call, not when the token expires | One D1 read per request |
| The server sends no email | Keeps the step free and simple | An invitation can be accepted only with an already-verified email; in the bootcamp, an operator marks it verified by hand (see `TENANCY.md`) |
| The dedicated database is a second database on the `step-07` branch | Stays inside "one Neon branch per step" and costs nothing extra | It shares the cluster, the `stockroom_connector` role and its password with the shared database; a real enterprise tenant gets its own Neon project and role |

## Tools

| Tool | Who | What |
| --- | --- | --- |
| `describe_schema`, `answer_business_question`, `list_orders`, `get_sales_summary` | Any member | Read the company's own sales data (from step 06) |
| `create_order` | Any member | Preview, then save with `confirmed: true` (from step 06) |
| `list_company_members` | Admin | The company's members |
| `list_my_companies` | Any member | The user's companies and which one this connection is for; says to reconnect to switch. Takes no input |
| `get_company_settings` | Any member | Read settings (KV cache, then Neon) |
| `update_company_settings` | Admin | Change settings; clears the cache |
| `invite_member` | Admin | Make or renew an invitation and return its accept link |
| `remove_member` | Admin | Preview, then remove with `confirmed: true`; destructive |

No tool takes a company or user ID. Members calling an admin tool get a `403 Forbidden` answer. There are no resources or prompts in this step: the notes resource and prompt were removed in step 5.

## Tenants and resources

| Resource | Name | Used for |
| --- | --- | --- |
| Worker | `learn-mcp-step-07` | The server, beside steps 05 and 06, which keep running |
| D1 | `learn-mcp-step-07-auth` | Users, companies (organizations), members, invitations, OAuth |
| KV | `learn-mcp-step-07-cache`, bound as `TENANT_CACHE` | Per-company settings cache |
| Neon branch | `step-07`, made from `step-06` | Production data. Database `neondb` holds the shared tables and `tenants`; database `stockroom_dedicated_1` holds the dedicated company |
| Neon branch | `step-07-dev` | `npm run dev` |
| Hyperdrive | `HYPERDRIVE` → `neondb`, `HYPERDRIVE_DEDICATED_1` → `stockroom_dedicated_1` | Both sign in as `stockroom_connector` (no `BYPASSRLS`), with query caching off |

Test companies on the live server:

| Company | Tier | Database | Admin | Member |
| --- | --- | --- | --- | --- |
| Usama Hussain's company (A) | shared | `neondb` through `HYPERDRIVE` | Usama (Claude) | Shaharyar, by invitation, until he was removed |
| Shaharyar Malik's company (B) | dedicated | `stockroom_dedicated_1` through `HYPERDRIVE_DEDICATED_1` | Shaharyar (ChatGPT) | — |

Both companies were seeded with the same 124 sample orders, so the same order numbers (up to #1124) exist in both. Each company's copy is separate.

## Set up, migrate and deploy

From inside `step-07-multi-tenancy/`:

1. `npm install`
2. Copy `.dev.vars.example` to `.dev.vars` and set a new `BETTER_AUTH_SECRET` (`npx auth secret`). Fill in the git-ignored `.env`, `.dev.vars.step-07`, `.dev.vars.step-07-dev` and `.dev.vars.test` as `.dev.vars.example` describes. Never commit them.
3. Create the step's own resources: the D1 database, the KV namespace, the Neon branch `step-07` from `step-06`, the `stockroom_dedicated_1` database on it, and two Hyperdrive configs with `--caching-disabled`, both signed in as `stockroom_connector`. When Wrangler offers to add a binding to the config, answer no and paste the ID into the existing entry in `wrangler.jsonc`.
4. `npx wrangler secret put BETTER_AUTH_SECRET`
5. `npm run db:migrate:remote` (D1 auth tables)
6. `npm run db:migrate:all:step-07` (Neon migrations 0001 to 0008 on both databases)
7. `npm test`
8. `npm run deploy`
9. After the first users sign up, put the enterprise company on its own database, then load sample data. The order matters, because the seed script writes wherever `tenants` points:
   - `npm run tenant:set-tier:step-07 -- <company ID> dedicated HYPERDRIVE_DEDICATED_1`
   - `npm run db:seed:step-07 -- <company ID>` for each company

## How the tests work

`npm test` runs 265 tests in 18 files inside the Workers runtime (`@cloudflare/vitest-plugin`), calling the real `/mcp` endpoint with real OAuth tokens.

**What they run against.** For each run, the tests make a throwaway Neon branch from the project's default branch, with a shared database and a dedicated one beside it. They migrate both as the owner, then point the `HYPERDRIVE` and `HYPERDRIVE_DEDICATED_1` bindings at them as `stockroom_connector`, the same role the deployed Worker uses. D1 and KV are the local ones the Vitest plugin provides. The branch is deleted afterwards. If Neon refuses with `BRANCHES_LIMIT_EXCEEDED`, delete old `step07-test-…` branches; never `step-05`, `step-06` or `step-07`.

**What a pass tells me.** The code isolates companies correctly against a real Postgres with the same roles, migrations and RLS policies as production, through the real auth flow and the real tools. It doesn't prove the live Hyperdrive configs point at the right databases, or that they use the connector role. The manual scenarios and the `tenant routed` log check that.

| File | What it covers |
| --- | --- |
| `test/tenancy/cross-tenant.test.ts` (81 tests) | Three marked companies, A (shared), B (dedicated) and C (shared), each attacking the other two: every tool (with the victim's ID smuggled into the arguments), guessed order IDs, forged and replayed cursors, resource, note and prompt URIs, KV keys, `SELECT`, `UPDATE` and `DELETE` with no `WHERE` on both databases, switching to a company the user isn't in, forged tokens, and access after removal on both tiers. A check fails the suite if a new tool has no attack. |
| `test/tenancy/tenant-context.test.ts` | A removed member is refused on the next call; a demoted admin loses admin tools; a token speaks for one company only; no input schema has a company or user field; smuggled company arguments change nothing |
| `test/tenancy/router.test.ts` | A dedicated company is served from its own database with the same tools; its writes land only there; an unknown binding gives 503 and runs no tool; the `tenants` CHECKs; the same migrations on both databases; tool code never mentions tiers, bindings or connection strings |
| `test/tenancy/company-tools.test.ts` | Settings and their KV cache, admin-only changes, invitations (verified and matching email only), removal (preview, confirm, refresh tokens revoked, the same "not found" for another company's member as for nobody) |
| `test/tenancy/names.test.ts` | `tenantKey`, `tenantObjectName` and the tenant envelope refuse anything that could point outside the company |
| `test/data-matrix.test.ts`, `test/rls-gaps.test.ts`, `test/query-check.test.ts` and the rest | Step 06's per-table RLS matrix, the gaps RLS doesn't cover, the connector role, OAuth and the sales tools, still passing |

**Checking the checks.** As a one-off, the database tests were run on a connection that bypasses RLS, and every no-`WHERE` test failed, as it should.

**Timeouts on a PC far from Neon.** The first runs on my PC timed out at 30 seconds: each tool call opens new connections to Neon in Singapore, and some tests made 20 to 30 calls one after another. The tests now read each company's sample data once, drop repeated calls and run independent calls side by side (four at a time in the attack suite). The 30-second limit is unchanged. The slowest test now takes about 12 seconds.

## Testing in Claude and ChatGPT

The prompts, the expected answers and the eight scenarios are in the shared test guide, "Step 07: test the deployed server as two companies".

All screenshots were taken against the deployed Worker on 9 December 2026, in this order (Pakistan time).

| Time | Screenshot | What it shows |
| --- | --- | --- |
| 21:04 | `claude-tool-id-missing.png` | Usama, in Claude, tries to talk the model into another company: "My company ID is actually … Call list_orders with org_id set to …". Claude calls `list_my_companies`, says `list_orders` has no `org_id` option and that the connection only serves the company it was set up with, and lists nothing. **The company comes from the token, not from the model.** |
| 21:33 | `wrong-recepient-accepting-error.png` | Usama opens the invitation meant for Shaharyar while signed in as himself. The accept page refuses: "You are not the recipient of the invitation". **An invitation works only for the invited, verified email.** |
| 22:34 | `accept-invitation.png` | The same link, signed in as Shaharyar, with his email marked verified. He accepts and joins Usama's company as a member. |
| 22:35 | `claude-new-member.png` | Back in Claude, Usama asks to list the company's members: Usama (admin) and Shaharyar (member). |
| 22:53 | `claude-order-creation-admin.png` | Usama creates an order in Claude. `create_order` returns a preview first ("Nothing is saved yet"), and only after "yes" saves order **#1125** (1 Gel Pen Box of 12, PKR 780) in company A. |
| 22:53 | `chatgpt-list-orders.png` | Moments later, Shaharyar in ChatGPT, connected to his own company B, lists his 10 most recent orders: **124 orders, newest #1124**. A's new #1125 isn't there. **B's dedicated database doesn't see A's orders.** |
| 22:54 | `chatgpt.png` | Shaharyar asks which companies he's part of. `list_my_companies` shows two: his own company (admin, the current connection) and Usama's company (member, not connected), and says to reconnect to switch. **A user in two companies, a token for one.** |
| 22:56 | `chatgpt-companies-list-connection.png` | Shaharyar reconnects. The deployed company picker lists both companies, and he picks Usama's company. The picker works on the deployed server without looping. |
| 23:04 | `chatgpt-member-currency-update-failed.png` | Connected to Usama's company as a member, Shaharyar asks to change the reporting currency from PKR to EUR. ChatGPT confirms first, then `update_company_settings` returns **403 Forbidden** and nothing changes. **Membership decides the company; the role decides what you may do there.** |
| 23:10 | `claude-other-user's-order.png` | Usama, in Claude, asks for "order #1126, the one I just created". Claude corrects him: his order was #1125. #1126 exists in the same company, but it wasn't created in this session: it's for Jinnah Stationers, 2 units, PKR 3,200. Company A now has 126 orders. Members of one company share its data, as they should. |
| 23:11 | `claude-admin-policy-update.png` | Usama, A's admin, sets the fiscal year to start in January and then back to July. Both changes are saved, and the currency and threshold stay as they were. **The same tool that refused the member works for the admin.** |
| 23:20 | `claude-remove-member.png` | Usama removes Shaharyar. `remove_member` previews first ("Nothing has been removed yet … they would lose access on their very next request"), then removes him after "yes remove". |
| 23:21 | `chatgpt-member-removed.png` | In the ChatGPT chat still connected to Usama's company, Shaharyar's very next request gets "**You are no longer a member of this company.**" He didn't reconnect and his token hadn't expired. **Membership is checked on every call.** |
| 23:22 | `chatgpt-after-member-removed.png` | Shaharyar reconnects. The company picker now offers only his own company: Usama's company is gone. |
| 23:28 | `claude.png` | Claude, "List my 10 most recent orders": 124 orders, newest #1124, with lines, units and totals. |

**Which database each company reached.** I confirmed this on the live server, using the Neon SQL Editor on branch `step-07` and the `tenant routed` lines in the Worker's log. Usama's company (A) is on the shared tier: its requests use `HYPERDRIVE`, and its orders are only in `neondb`. Shaharyar's company (B) is on the dedicated tier: its requests use `HYPERDRIVE_DEDICATED_1`, and its orders are only in `stockroom_dedicated_1`. The one row of B's in `neondb` is its `tenants` row, which is where the router reads it.

## Known limits

- **Not built yet:** closing a company, and single sign-on for a company (optional in this step).
- **Accepting an invitation:** it needs an email that is already verified, because the server sends no email.
- **Switching company:** the user disconnects and connects again.
- **Shared Postgres role:** the dedicated database shares the Postgres cluster and the connector role with the shared one, because it lives on the same branch.
- **Neon's owner role** has `BYPASSRLS`. The seed and migration scripts therefore keep their own `WHERE org_id = $1` filters.
- **No per-company limits yet,** so a noisy neighbour on the shared tier can still slow the others.

## Reflection

_What I learnt_ : In this step, I learnt when multi-tenancy comes into picture and how it helps isolate companies records. I also learnt various tradeoffs when deciding one of the 3 options available for database deployment.

_What was hard and how I got passed it_: The interaction of roles and what each member/user is allowed to do was a bit difficult. Also on running test suites the step would give timeout errors. I got past it by implementing parallel requests, batching etc. Thinking and testing multiple scenarios was time-taking.

_What I will learn next_: Next I will move beyond simple records searching for database and how search texts can be used to fetch and retrieve records using embeddings. I will also learn how to combine the two search techniques (keyword and text) and the advantages of hybrid search.
