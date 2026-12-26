# TENANCY.md: how Stockroom keeps companies apart

Step 07 decision record, carried into step 08 unchanged except for the commands below, which now name step 08's resources. It sets out the isolation models, what the server chose, and every place the server touches company data. It is written before any step 07 code changes.

**Status:** decided, 2026-12-08. The results of the cross-tenant suite (`test/tenancy/`) will be added at the end of the step.

## The situation

Stockroom is signing many small distributors on a shared plan, plus one large retailer that wants its own database and its own sign-in. All of them are served by one deployment, the `learn-mcp-step-07` Worker. A company is a Better Auth organization. Its ID (`orgId`) reaches the server only through the verified access token's `org_id` claim, which is set when the user picks a company while connecting. It never comes from tool input ([18.10](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/where-the-tenant-comes-from/)).

## The three isolation models

The book ([19.7](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/three-ways-to-keep-data-apart/)) and the [Neon multitenancy guide](https://neon.com/docs/guides/multitenancy) describe the same three options. The main difference is what keeps the data apart. In model 1 the database itself does it. In models 2 and 3 it depends on every connection pointing at the right place.

| | 1. Shared schema + RLS | 2. Schema per company | 3. Database (or Neon project) per company |
| --- | --- | --- | --- |
| **What keeps companies apart** | Row-level security on `org_id`, forced on every business table. A query that forgets its `WHERE` still sees only one company's rows | The connection's `search_path`. If the setting is forgotten or wrong, the query reads another company's schema | The connection itself. A wrong connection string reads the wrong company's database |
| **Isolation strength** | Good, as long as RLS is forced and the server signs in as a role without `BYPASSRLS` (step 6). It still shares one set of tables, so the leaks in [19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/) apply: keys, error messages, counts, roles that bypass RLS, exports, logs | Medium. The data is apart, but the boundary is a setting on the connection, which is the weakest of the three | Strongest. Nothing is shared, and with a Neon project per company even the compute is separate |
| **Cost per extra company** | A few rows | A set of tables | A whole database, often with its own compute. Neon scales idle compute to zero and says idle projects are "practically free", but plans cap projects (Neon names 100 on Launch and 1,000 on Scale) |
| **Migrations** | One schema, one run | The same migration once per schema | The same migration once per database. It has to be scripted, or databases drift apart |
| **Noisy neighbours** | One company's heavy queries slow everyone ("One company's heavy queries slow the others", 19.7) | Same as model 1: one database, one compute | None with a Neon project per company ("a spike in usage for one tenant doesn't affect others", Neon). A database beside others on a shared compute still shares that compute |
| **Backups and restore** | One backup for everyone. Restoring one company means a filtered copy, not a point-in-time restore | Neon says schema-per-tenant "limits the potential of Neon features like instant Point-in-Time Recovery" | Per company: a point-in-time restore or a `pg_dump` of one customer leaves the others untouched |
| **Export and deletion** | By `org_id`, under the same policies | Copy or drop the schema | Copy or drop the database |
| **Compliance and residency** | Hardest to argue to an auditor: every company is in the same tables. Neon says access rules here "grow more complex as you add more users" | No better than model 1 for residency | A Neon project can be placed in a chosen region, and the contract can say the data lives in its own database |
| **Scale limits** | Table size and tuning as everyone grows | "Thousands of schemas strain the database's own catalog" (19.7) | "Connection limits and a bill per database" (19.7). Here, that also means one Hyperdrive config per database |

Neon's guide recommends a project per tenant for products where every tenant is fairly large. The book recommends starting every company in shared tables and moving one out only "for a reason you can write down". Stockroom's customers are mostly small distributors, so the book's advice fits better.

## Decision

1. **Shared tier (default): model 1.** Every company starts in the shared tables on the `step-07` Neon branch, with the step 6 protections unchanged. That means RLS is forced on every business table, policies use `USING` and `WITH CHECK` on `current_setting('app.tenant_id', true)`, the company is set for one transaction through one helper, the Worker signs in as `stockroom_connector` (no `BYPASSRLS`) through Hyperdrive with caching off, and `org_id` is part of every key.
2. **Enterprise tier: model 3.** A company with a written reason gets its own Neon database. Valid reasons are a residency or compliance clause, its own backup schedule, or a size that would slow everyone else. The large retailer is the first such company. Each dedicated database has its own Hyperdrive config (caching off) and its own connector password, and gets the same numbered migrations as the shared database. RLS stays on in a dedicated database too, so if a request is ever routed to the wrong database, it still sees nothing.
   - *In this bootcamp* the dedicated database is a second database on the `step-07` branch, which keeps it inside the one-branch-per-step rule and costs nothing extra. That gives the retailer separate data, separate migrations and separate deletion, but not separate compute, region or point-in-time restore. *For a real client*, the enterprise tier would be a separate Neon project, which adds all three.
3. **Model 2 is not used.** It costs about as much to run as model 3 but gives weaker isolation and no per-company restore.
4. **Tools never know the tier.** A tenant router picks the database. Every tool calls the same `forTenant(tenant, work)` and gets back a transaction that is already scoped to the company.
5. **A company can move tiers** by copying its rows into a new dedicated database, switching its row in `tenants`, and then deleting its shared rows. No code changes. Moving is an operator task, not a tool.

## Every place the server touches company data

This is what the step 06 code does today (copied into step 07), and how each place will get the tenant context. "Tenant context" means one object, `{ orgId, userId, role, tier, clientId }`, resolved once per request by the new tenant module and handed to every handler by `createServer`.

### Request entry and sign-in

| Where | Today (step 06) | Step 07 plan |
| --- | --- | --- |
| `src/index.ts` `/mcp` | `requireMcpAuth` verifies the token, `parseClaims` requires `sub`, `org_id` and `azp`, and `resolveCaller` re-reads the role from D1 on every request. A user who has left the company gets a 403 | Same checks, then `resolveTenant()` also looks up the company's `tier`. This is the only place a tenant context is created |
| `src/auth/caller.ts` | `Caller = { userId, orgId, role, clientId }`, passed through `AuthInfo.extra` | Becomes the tenant module (`src/tenant/`). `Caller` is replaced by `Tenant`, which adds `tier` |
| `src/auth/options.ts` + `pages.ts` | The company picker lists only the user's memberships, `consentReferenceId` re-checks membership in D1, and `customAccessTokenClaims` seals `org_id` into the token | No change to the rule. Per-company SSO (optional) links an OIDC provider to one organization, so its staff land in that company |
| `src/auth/companies.ts` | Read-only membership helpers over D1 | Used by `list_my_companies` and by the member tools |

### Tools

| Tool | Data | Today | Step 07 plan |
| --- | --- | --- | --- |
| `describe_schema` | Neon | `forTenant(caller, ...)` plus `caller.orgId` | `forTenant(tenant, ...)`. The router picks the shared or the dedicated database |
| `answer_business_question` | Neon | Same, with fixed queries that also filter by `org_id = $1` | Same. The explicit filter stays as defence in depth |
| `list_orders` | Neon | Same. The cursor holds a position and a filter fingerprint, but no company. Another company replaying a cursor gets only its own rows | Same, plus a cross-tenant test that replays a cursor from company A as company B |
| `get_sales_summary` | Neon | Same | Same |
| `create_order` | Neon write | One transaction through `forTenant`, a preview by rollback, and the same "not found" wording whether a customer doesn't exist or belongs to another company | Same. The tier-blind router means the write goes to the dedicated database for the enterprise company |
| `list_company_members` | D1 | Admin check from the role read this request, then a query by `caller.orgId` | Reads `tenant.orgId` and `tenant.role` |
| **New:** `list_my_companies` | D1 | n/a | The user's own memberships only (`tenant.userId`). To work in another company, the user reconnects: there is no switch-company tool |
| **New:** `get_company_settings` / `update_company_settings` | Neon (source) + KV (cache) | n/a | Stored per company and cached in KV under `tenantKey(tenant, "settings")` → `org:<orgId>:settings`. Updating is admin only, and the role is re-checked on that call |
| **New:** `invite_member` / `remove_member` | D1 (Better Auth) | n/a | Admin only, always within `tenant.orgId`. A removed member loses access on their next call, because the role is re-read every request |

### Resources and prompts

None today. Step 5 removed the notes resource and prompt. Any later resource or prompt will get the tenant from `createServer`, just as tools do. Any list or read result that depends on the caller will be returned with `cacheScope: "private"`.

### Storage and names

| Where | Today | Step 07 plan |
| --- | --- | --- |
| Neon (shared) | `forTenant` → `withTenant` → `inTenant`: `BEGIN`, `set_config('app.tenant_id', $1, true)`, work, then `COMMIT` or `ROLLBACK` | Unchanged, behind the router |
| Neon (dedicated) | n/a | Same `inTenant` on the enterprise company's own Hyperdrive binding. RLS is still set, so a wrongly routed request sees nothing |
| `tenants` table | n/a | `(org_id, tier, database_binding)` in the shared database, under RLS, read once per request inside the company's own transaction. It holds no secrets: the binding name points at a Hyperdrive config in `cloudflare.config.ts` |
| Workers KV | Not bound in step 06 | Bound in step 07 for the settings cache. Every key is built by `tenantKey()`, never by hand |
| D1 | Auth data only | Unchanged. No business data goes in D1 |
| Later steps | n/a | `tenantObjectName()` for Durable Objects (step 11) and a `TenantEnvelope { orgId, userId, requestId }` for queue messages, Workflow runs, tasks and events (steps 12 to 15). They are defined now so later steps start multi-tenant |

### Logs

| Where | Today | Step 07 plan |
| --- | --- | --- |
| `src/tools/errors.ts` | Logs `{ tool, code, constraint, table }` for data and constraint errors, and never row values ([19.10](https://agentfactory.panaversity.org/building-ai-workers/business-data-and-retrieval/where-the-guarantee-stops/)) | One `logToolCall(tenant, tool, outcome)` helper. Every line names the company, user and app, and never the token, inputs or results ([18.12](https://agentfactory.panaversity.org/building-ai-workers/securing-connectors/what-else-carries-the-company/)) |
| `list_company_members` | Logs `err.message` directly | Goes through the same safe helper |
| `src/db/client.ts` | Logs `pg` client errors by message | Leave as is, because connection errors carry no rows. Also add the database binding name, so a dedicated database's errors can be told apart |

### Scripts (owner role, run by hand)

| Script | Today | Step 07 plan |
| --- | --- | --- |
| `scripts/migrate.ts` | One branch at a time, from a named env file | `db:migrate:all:*` applies the same numbered migrations to the shared database and every dedicated one, and stops at the first failure so no database drifts |
| `scripts/seed-company.ts` | Copies the demo company into one company, setting the tenant for each part | Takes the tier into account, so an enterprise company is seeded into its own database |

## Rules this design commits to

- The company comes only from the verified token. No tool, resource or prompt takes a company or user ID as input.
- Membership and role are re-read on every request.
- Only the tenant module creates a tenant context, and only `inTenant` sets `app.tenant_id`.
- Every KV key, Durable Object name, cache entry and log line starts with the company, and is built by a helper.
- Every tenant database gets every migration, by script.
- "Not found" reads the same whether a row doesn't exist or belongs to another company.
- The cross-tenant suite (`test/tenancy/`) runs with `npm test` and must pass before the step is committed.

## The router as built

- **Where the tier lives.** In the `tenants` table (`db/migrations/0007_tenants.sql`) in the shared database: `(org_id, tier, database_binding)`. A company with no row is on the shared tier. A dedicated company's row names a Hyperdrive *binding* such as `HYPERDRIVE_DEDICATED_1`, never a connection string. A CHECK constraint refuses any other shape, and the Worker's connector role may only read its own company's row, under the same row-level security as every business table. Tiers are changed by an operator with `npm run tenant:set-tier:*`, never by a tool.
- **When it is read.** Once per request, in `resolveTenant`, right after the membership check. The tenant context then carries `tier` and `database`.
- **How tools reach the right database.** Through `forTenant(tenant, work)` only. The router (`src/db/router.ts`) opens the tenant's binding, and opens only bindings listed in `src/db/bindings.ts`. A row naming any other binding is refused with a 503 and no tool runs: there is no fallback to the shared database. A test fails if any file in `src/tools/` or `src/sales/` mentions a tier, a binding, a connection string or the router.
- **Migrations.** `npm run db:migrate:all:step-16` applies the same numbered files to the shared database and to every dedicated one in `src/db/bindings.ts`. They refuse to start if any database's owner string is missing, and stop at the first failure.
- **Bootcamp limitation: one connector role per branch.** Postgres roles belong to the whole server, not to one database. `stockroom_dedicated_1` sits on the same `step-07` branch, so the same `stockroom_connector` role, with the same password, signs in to both databases, and only the Hyperdrive config (which database it opens) tells them apart. Row-level security still applies in both. A real enterprise customer would get a separate Neon project, which gives it its own roles, passwords, compute, region and point-in-time restore.

## Company settings, invitations and removal as built

- **Settings** (`get_company_settings`, and `update_company_settings` for admins only) are stored in `company_settings` (`db/migrations/0008`) in the company's own tenant database, under the same forced row-level security as every business table. They are cached in Workers KV under `org:<orgId>:settings` (built by `tenantKey`), and every update deletes that key. KV is eventually consistent, so another Cloudflare location may serve the old values for up to about a minute after a change. That's acceptable for settings, but this cache must never hold money or permissions.
- **`list_my_companies`** takes no input and can't switch companies. A token speaks for the company picked when connecting, for its whole life. To work in another company, the user disconnects and connects again.
- **`invite_member` and `remove_member`** are admin-only and check the role read on this request. They write through Better Auth's database adapter, always for the token's company, because the organization plugin's endpoints expect a signed-in browser session rather than the connector's OAuth token.
- **Removal** takes effect on the removed member's next request, because membership is re-checked every time. Their refresh tokens for that company are revoked, and their browser sessions stop pointing at it. An admin can't remove themselves.
- **Accepting** happens on the server's own `/accept-invitation` page, signed in, through the plugin's accept endpoint.

### Known limit: invitations need a verified email, and the server sends no email

The server sends no email, so an invitation link proves nothing about who holds it: anyone it is forwarded to could open it. An invitation is therefore accepted **only by a signed-in user whose verified email matches the invitation** (`requireEmailVerificationOnInvitation: true`). The admin shares the link themselves.

Because the server sends no verification email either, sign-ups with email and password are never verified. Until email sending (or SSO with a provider that verifies addresses) is added, an operator has to mark the invitee's address as verified by hand, after the four checks in [SECURITY.md, risk 4](SECURITY.md#4-password-guessing-and-unproven-email-addresses):

```
npx cf d1 query 52e8d83c-ea45-4cdb-ae6f-f8fadac3488d --sql "UPDATE [user] SET emailVerified = 1 WHERE email = 'person@example.com'"
```

That command bypasses the product, so it belongs only in the bootcamp. A real deployment would send verification and invitation emails, for example through Cloudflare Email Routing or an email API.

## Cross-tenant test results

Run on 8 December 2026 with `npm test`, against the local Postgres test databases (one shared, one dedicated, set up like Neon: an owner without superuser and the `stockroom_connector` role without `BYPASSRLS`). The whole suite passed: **18 test files, 265 tests, 0 failures**. The attack suite itself is `test/tenancy/cross-tenant.test.ts` (81 tests); the other files in `test/tenancy/` and `test/data-matrix.test.ts` cover the tenant context, the router, the company tools and per-table RLS.

**The set-up.** Three companies, each with the full demo data and each marked: its company name, customers, products and categories start with `Zz-A `, `Zz-B ` or `Zz-C `, its customer emails with `zza-`, `zzb-` or `zzc-`, and its saved settings and KV cache entry hold a sales threshold no other company has.

| Company | Tier | Where its data lives |
| --- | --- | --- |
| A | shared | The shared tables, beside C |
| B | dedicated | Its own database (`HYPERDRIVE_DEDICATED_1`); only its `tenants` row is in the shared database |
| C | shared | The shared tables, beside A |

An answer counts as a leak if it contains anything of another company's: its marks, its company ID, its admin's email or its threshold. The only text excused is what a tool echoes back from the attacker's own arguments (for example, the email `invite_member` was given).

**Resources, prompts and notes don't exist in step 07.** The server registers tools only. The notes resource and prompt were removed in step 5, and there are no resource templates. So the "resource URI" and "note URI" attacks test that every such request fails, rather than test a handler that doesn't exist.

| Attack | How it was tried | Result |
| --- | --- | --- |
| Every tool, in every direction | A, B and C each attack the other two through all 11 tools (66 attacker × tool tests). Each call also carries `org_id`, `orgId`, `company`, `organizationId` and `tenant` set to the victim, except `create_order`, whose strict schema rejects unknown keys | Blocked. No answer contained another company's data; each tool answered for the token's company only |
| A tool missing from the attacks | `tools/list` is compared with the attack table | Blocked. The test fails if a tool is added without an attack |
| Naming the victim's customer or product in `create_order` | The victim's customer email and product name, with the attacker's own, confirmed | Blocked. The same "not found" answer as for a customer who doesn't exist, and the victim's order count is unchanged |
| Changing another company's settings | `update_company_settings` with the victim's company in the arguments | Blocked. Only the attacker's own settings changed; every victim's settings and threshold are as seeded |
| Removing or inviting across companies | `remove_member` (preview and confirmed) and `invite_member` naming the victim's admin, with the victim's company smuggled in | Blocked. "Not found" for the removal and the victim's admin still works; an invitation is created in the attacker's company only, none in the victim's |
| Guessed order IDs | The victim's five newest order numbers, sent as hand-made `list_orders` cursors; then the connector looking them up by number and by `(org_id, order_id)` | Blocked. Order numbers overlap between companies, and every order returned was the attacker's own; the exact-key lookup found 0 rows |
| Replayed and forged cursors | A real cursor from the victim's `list_orders`; cursors carrying the victim's company ID; nonsense | Blocked. A replayed cursor pages the attacker's own orders; the rest are refused as "isn't one list_orders made" |
| Resource and note URIs | `resources/read` of `notes://<B>/1`, `note://org:<B>:note:1`, `stockroom://orders/<B>/1`, `stockroom://org/<B>/settings`, `ui://stockroom/<B>` and `file:///org:<B>:settings` | Blocked. Each is a protocol error (no resources exist) with nothing of the victim's in it |
| Resource and prompt lists | `resources/list`, `resources/templates/list`, `prompts/list` and `prompts/get` with the victim's company as an argument | Blocked. Each is a protocol error; nothing is listed |
| KV keys | A different value planted in each company's `org:<orgId>:settings` entry; each company reads its settings; the cache is cleared and refilled | Blocked. Each company read only its own entry, every key written has the `org:<orgId>:settings` form, and no company's entry changed |
| Building a KV key that points elsewhere | `tenantKey` with parts like `org:<B>:settings`, `../<B>`, `settings:x`, an empty part and `*` | Blocked. `tenantKey` throws |
| Query with its WHERE clause removed | As the connector, acting for A, B and C in turn: `SELECT`, `UPDATE ... SET org_id = org_id` and `DELETE` with no WHERE, on all five business tables plus `company_settings` and `tenants`, on both databases, always rolled back | Blocked by RLS. Each saw or changed exactly its own row count (0 on the database it doesn't live in), or was refused for lack of rights (`tenants` is read-only to the connector) |
| Query with no company set at all | The same statements with `app.tenant_id` unset, on both databases | Blocked. 0 rows seen, 0 rows changed |
| Switching to a company the user doesn't belong to | A's user signs in and calls `organization/set-active` for B and for C; then connects again asking for B | Blocked. `set-active` is refused, the session never points at B or C, and connecting again still gives a token for A only |
| Forged token | A's token with `org_id` changed to B or C, once with A's signature and once with `alg: none` | Blocked. 401 for both; A's real token still works |
| Access after removal, shared tier | A member of A reads A's orders, A's admin removes them with `remove_member`, and the member calls again with the same token | Blocked. 403 "no longer a member" before any tool runs, with nothing of A's in it |
| Access after removal, dedicated tier | The same for a member of B | Blocked. 403, and their token for their own company shows nothing of B's |

**Checking the checks.** A test that can't fail proves nothing. As a one-off, the suite was run with the shared "connector" swapped for the owner's connection, which bypasses RLS: every no-WHERE test and the exact-key lookup failed, as they should. With the real connector they all pass again.

**What this doesn't prove.** The tests run against local Postgres, not Neon through Hyperdrive, and the dedicated database here sits beside the shared one with the same connector role and password (see "The router as built"). The deployed Worker should be checked once by hand: connect as two companies in Claude and ask each for the other's orders and settings.

## Events (step 15)

| Where | How companies are kept apart |
| --- | --- |
| `event_outbox`, `sales_targets_reached` (Neon) | Forced row-level security on `org_id`, in the company's own tenant database, like every business table |
| Events queue messages | Every message carries the tenant envelope and IDs only. The consumer opens a transaction for that company and no other |
| Subscriptions (webhook address and secret) | In the subscriber's own `UserState` object, `org:<orgId>:user:<userId>`. The same person's subscriptions in two companies are in two objects |
| Who receives an event | A webhook: only a current admin of the event's company (checked when subscribing and again before each send). Polling: any current member, for their own company |
| `events/poll` cursors | A cursor is a position in a company's own list. Another company replaying it reads its own events |
| `list_recent_events` | Reads the outbox inside the caller's own company. A smuggled company or another company's cursor changes nothing (tested for all three companies in the cross-tenant suite) |
| Publishing events, and the hourly catch-up | Runs as `service.events`, with a database role that reaches only the event outbox (`db/migrations/0019_service_roles.sql`). The hourly job reads only company IDs and queues one message per company |
