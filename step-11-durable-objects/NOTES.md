# Step 11 notes: Durable Objects

**Live MCP URL:** https://learn-mcp-step-11.usamahussain2.workers.dev/mcp

## The story in one paragraph

Until step 10, Stockroom's server forgot everything between two messages. That is by design: a Worker keeps nothing in memory between requests. But real salespeople don't place an order in one breath. They say "start an order for Data Darbar", then "add 2 desks", then "oh, and 3 lamps, dated yesterday", then "submit". Something has to remember the half-built order in between, safely, for that one person only. Stockroom also asked for a guard so that one user (or a model stuck in a loop) can't hammer the write tools. In this step I gave every user their own small, always-consistent memory: a **Durable Object** called `UserState`. It holds the user's **draft order** and counts their **write calls** for a rate limit. Neon stays the real database: a draft only becomes an order when it is submitted.

> 🏬 **Stockroom's ask:** let a salesperson build an order over several messages, and stop any single user from making too many changes too fast.

## What I added, at a glance

| Added | What it is | Why it's here |
| --- | --- | --- |
| `UserState` Durable Object | One small object per company and user, with its own SQLite storage | Remembers the draft and the write count, strongly consistent, and runs one request at a time |
| `add_to_draft` tool | Adds products (and optionally the customer and order date) to my draft | Build an order over several messages |
| `view_draft` tool | Shows my draft (read-only) | Check before submitting |
| `clear_draft` tool | Empties my draft (destructive, safe to repeat) | Start over |
| `submit_draft` tool | Shows a priced preview first, then saves the order to Neon on confirmation | Turns the draft into a real order |
| Write rate limit | 20 changes per user per rolling 60 seconds, on all 9 write tools | Stops runaway loops and abuse |
| 24-hour draft alarm | A timer inside the Durable Object that empties a draft left untouched for 24 hours | Old drafts don't pile up forever |
| New tests | Draft tools, alarm, rate limit with truly simultaneous calls, cross-tenant draft attacks, a schema check | Proof, not just screenshots |

**Technologies new in this step:** Cloudflare Durable Objects (SQLite-backed), the Durable Object Alarms API, and the Workers Vitest helpers `runInDurableObject`, `runDurableObjectAlarm` and `evictDurableObject`. Everything else (Better Auth, D1, Neon through Hyperdrive, KV, the tenant module) came from earlier steps.

## The salient code files

If you only read five things in the code, read these. Everything else in the step is wiring around them.

1. **`userStateFor(tenant)`** in `src/state/user-state-stub.ts`. It finds *my* Durable Object. The name is built by the tenant helper as `org:<orgId>:user:<userId>`, from the verified sign-in token, never from anything the model typed. Same name, same object, every time. This one line is the whole tenant-isolation story for this step.
2. **`addToDraft(change)`** in `src/state/user-state.ts`. Checks the limits (at most 50 lines, quantity 1 to 10,000), then in one `transactionSync` inserts or updates the line, keeps the existing customer and date unless new ones are given, bumps the draft version and pushes the 24-hour alarm forward.
3. **`takeWriteSlot(limit)`** in `src/state/user-state.ts`, called by **`checkWriteLimit(tenant, tool)`** in `src/state/rate-limit.ts`. Deletes write records older than 60 seconds, counts what's left, and either says "no, wait N seconds" or records the call and says "yes". Every write tool calls `checkWriteLimit` first.
4. **The `submit_draft` handler** in `src/tools/draft-order.ts`. Preview first (saves nothing), then on `confirmed: true` with the matching `draft_version` it saves the order through the existing `createOrder`, and only *after* Neon commits does it clear the draft with `clearDraft(draft.version)`.
5. **`alarm()`** in `src/state/user-state.ts`. When the timer fires, it re-reads the draft: if it's empty it stops; if it was changed in the last 24 hours it sets a new alarm; otherwise it empties the draft and logs `draft_expired`.

## The files, and what each important method does

### `src/state/user-state.ts`: the Durable Object itself

It keeps four small tables in its own SQLite storage:

- `meta`: two values, `draft_version` (goes up on every change) and `first_used_at`.
- `draft`: one row (id 1) with `customer_lookup` (what the user typed, an email or name), `customer` (the real name found in Neon), `order_date` and `updated_at`.
- `draft_lines`: one row per product, keyed by the lower-case product name (`product_key`), with the real `product` name, `quantity` and `position` (the order they were added in).
- `write_calls`: one row per allowed write call, with the time `at` in milliseconds.

Methods:

- `describe()`: what the object is and who it belongs to (used by tests).
- `viewDraft()`: returns the draft, its lines and its version.
- `addToDraft(change)`: described above. Adding a product that's already in the draft adds to its quantity instead of making a second line.
- `clearDraft(expectedVersion?)`: empties the draft and cancels the alarm. If a version is given and the draft has changed since, it refuses (`cleared: false`), so it never throws away lines added in the meantime.
- `emptyDraft()`: the private helper that deletes the lines and the draft and bumps the version in one transaction.
- `takeWriteSlot(limit)`: the rate limit (above). Refused calls are not recorded, so being refused doesn't make the wait longer.
- `alarm()`: the 24-hour clean-up (above).

### `src/state/user-state-stub.ts`

- `userStateFor(tenant)`: builds the name with `tenantObjectName(tenant, "user")` and returns the object's stub with `getByName(name)`.

### `src/state/rate-limit.ts`

- `DEFAULT_WRITE_CALLS_PER_MINUTE = 20` and `writeLimitFrom(value)`, which reads `WRITE_CALLS_PER_MINUTE` from the config (20 in production, 1000 in tests so normal tests aren't throttled).
- `checkWriteLimit(tenant, tool)`: returns nothing when the call may go ahead, or a clear, recoverable error: *"Rate limit reached: each user can make at most 20 changes a minute… Nothing was done. Wait 33 seconds (until 09:05:43 UTC), then call add_to_draft again with the same arguments. Tools that only read, such as view_draft and list_orders, still work meanwhile."* If the Durable Object can't be reached, it **fails closed**: the write is refused rather than let through unchecked.

### `src/tools/draft-order.ts`

- `registerDraftOrderTools(server)` registers the four draft tools with Zod 4 schemas from `src/sales/draft-shapes.ts` and the right annotations (`view_draft` read-only, `clear_draft` destructive and idempotent).
- `add_to_draft` checks the customer and the products in Neon *when they're added* (in a read-only transaction that is rolled back), so a typo is caught now, not at submit time, and the real names are stored.

### Smaller changes

- `src/sales/create-order.ts`: `findCustomer`, `findProducts` and their types are now exported, so the draft tools reuse them instead of copying them.
- `src/server.ts`: registers the draft tools. `src/index.ts`: exports `UserState`.
- The rate-limit check was added to all 9 write tools: `create_order`, `add_to_draft`, `clear_draft`, `submit_draft`, `update_company_settings`, `update_company_playbook`, `invite_member`, `remove_member`, `add_policy_document`. Read-only tools (including `start_order`, which only opens the form) are not counted.
- `cloudflare.config.ts`: declares the object as `exports: { UserState: exports.durableObject({ storage: "sqlite" }) }` and adds `WRITE_CALLS_PER_MINUTE`. No database schema changed in Neon or D1 in this step.
- `src/playbook/playbook.ts`: the ChatGPT fix (see Observations).
- `vitest.config.ts`: the test limit of 1000 writes a minute, plus `maxWorkers: 4` and longer time-outs.

## Design decisions and tradeoffs

- **One draft per user, not many.** Simple to explain and to use ("my draft"). The tradeoff: a user can't build two orders at once. If they start a draft for a second customer, the new customer replaces the old one on the same draft. A list of named drafts would fix this, at the cost of more tools and more for the model to get wrong.
- **Store what the user typed (`customer_lookup`) as well as the real name, not a customer ID.** The existing `createOrder` already looks a customer up by email or name, so `submit_draft` reuses it unchanged. The tradeoff: if the customer is renamed or deleted between adding and submitting, the lookup at submit time fails with a clear error and the draft is kept.
- **Check customers and products when they're added.** Errors show up at the moment the user can fix them. The tradeoff: one extra Neon read per `add_to_draft`. Prices are *not* stored in the draft; they're read fresh at submit time, so the preview always shows today's price.
- **Preview, then confirm with `draft_version`.** Nothing is saved without a second, explicit step, and the version proves the user confirmed *this* draft. If the draft changes between preview and confirm, the confirm is refused and a new preview is needed.
- **Clear the draft only after Neon commits.** If saving fails, the draft is still there to retry.
- **A rolling 60-second window, not a fixed minute.** Each call stops counting exactly 60 seconds after it was made, so nobody can fire 20 at 09:00:59 and 20 more at 09:01:00. The tradeoff: a slow caller can get more than 20 through in a long burst (see the ChatGPT observation below). That is correct: the rule is 20 in *any* 60 seconds, not 20 per conversation.
- **Why 20 a minute?** It's well above what a person does by hand, and low enough to stop a loop quickly. It's a config value, so a company plan could change it later (step 20).
- **The draft lives in a Durable Object, not KV or Neon.** KV can be up to a minute stale, so two quick `add_to_draft` calls could lose a line. Neon would work, but a draft isn't business data yet, and every keystroke-level change would hit the database. A Durable Object runs one request at a time and is strongly consistent, which is exactly what a draft and a counter need.

## What happens when something goes wrong

| If… | What happens |
| --- | --- |
| Neon is down when I add or submit | `add_to_draft` can't check the product, so it refuses and the draft is unchanged. `submit_draft` fails before committing and the draft is kept. |
| The Durable Object can't be reached | Draft tools fail with a clear error. The rate limit fails closed, so all write tools are refused until it's back. Read tools in Neon still work. |
| Neon commits the order, but clearing the draft fails | The order is saved and the reply says the draft couldn't be emptied and to call `clear_draft`. If the user ignores that and confirms the same draft again, a duplicate order is possible. I decided not to add a guard for this now; it would need an idempotency key stored with the order. |
| The draft changed while the order was being saved | The version no longer matches, so the draft is kept (not wiped), and the reply says so. |
| The alarm fires twice or late | Alarms are delivered at least once, so `alarm()` re-reads `updated_at` each time and only empties a draft that is really 24 hours idle. Running it twice is harmless. |
| Two calls arrive at the same instant | The object handles them one after the other, so the count is exact. The unit test proves it (below). |
| A user is removed from the company | The tenant module re-checks membership on every request, so they can't reach their object any more. Their old draft simply expires after 24 hours. |
| The model passes another company's or user's ID | There's no input for it. The object name only ever comes from the verified token. |

## Setup, deployment and testing, step by step

This is the order I actually did things in. Claude ran the `cf` commands and I approved each one; anything with a password or secret I ran in my own terminal.

### 1. Copy the step

1. Copied step 10 into `step-11-durable-objects/`: source and config only (no `README.md`, `NOTES.md`, `node_modules`, `.dev.vars` or build output).
2. Changed every `10` to `11`: the Worker name `learn-mcp-step-11`, the server name, `BETTER_AUTH_URL`, the scripts. Set `compatibilityDate` to `2026-12-17`.
3. `npm install`.

### 2. New accounts (why, and one trap)

- The free plan only allows a few Hyperdrive configs, and my old account had used them up on steps 7 to 10. So this step runs on a **new Cloudflare account** (workers subdomain `usamahussain2.workers.dev`) and a **new Neon project**. Earlier steps stay live on the old accounts while they're graded.
- **Trap:** an old `CLOUDFLARE_ACCOUNT_ID` environment variable on my machine still pointed at the old account. `cf` reads that variable *before* the `accountId` in `cloudflare.config.ts`, so `npx cf whoami` showed the old account and `kv namespaces create` said the namespace "already exists". Removing the variable fixed it. Now `accountId` in `cloudflare.config.ts` decides.

### 3. Give the step its own resources

1. **D1** sign-in database `learn-mcp-step-11-auth`, with the Better Auth migrations applied: `npm run db:migrate:local` first, then `npm run db:migrate:remote`. The D1 ID is written in both `cloudflare.config.ts` (for the binding) and `package.json` (because `cf d1 migrations apply` needs the ID on the command line).
2. **KV** namespace for `TENANT_CACHE` (company settings, cached 5 minutes).
3. **Neon** (new project): a shared database and a dedicated database. I put the owner connection strings in the git-ignored `.dev.vars.step-11`, then:
   - `npm run db:migrate:all:step-11` runs every Neon migration on **both** databases (shared and dedicated) in one go. Migration `0005` creates the `stockroom_connector` role **without** `BYPASSRLS`.
   - `npm run db:seed:step-11` seeded the companies' customers, products and orders, and `npm run tenant:set-tier:step-11` put Tanveer Ahmad's company on the dedicated tier.
4. **Hyperdrive**: two configs, `HYPERDRIVE` (shared) and `HYPERDRIVE_DEDICATED_1` (dedicated), both connecting as `stockroom_connector`, with query caching off.
5. **Durable Object**: nothing to create. It's declared in `cloudflare.config.ts` and appears on the first deploy; each object appears the first time a user touches it.
6. **Secrets**: a new `BETTER_AUTH_SECRET` for the new account, set from my own terminal so it never went into the chat. `BETTER_AUTH_URL` points at `https://learn-mcp-step-11.usamahussain2.workers.dev`. No Neon schema change in this step; no new D1 table either.

### 4. Test locally

1. `npm run typecheck`: passes.
2. `npm test`: **450 tests passed in 38 test files** (details in **Tests** below).

### 5. Deploy

1. `npm run deploy` (I ran it myself). It builds the widgets and runs `cf deploy`.
2. `npx cf durable-objects namespaces list` shows the `UserState` namespace on the new account.

### 6. Test in the clients

1. **Claude:** added the connector with the `/mcp` URL and signed in as `usamahussain@example.com` (admin of my **shared-tier** company).
2. **ChatGPT:** added it as a custom MCP server under Plugins and signed in as `tanveerahmad@example.com` (admin of a **dedicated-tier** company, served through `HYPERDRIVE_DEDICATED_1`).
3. In each one: built a draft over several messages, viewed it, submitted it, checked the latest orders, then ran the rate-limit test. Meanwhile I watched the Durable Object's tables in the Cloudflare dashboard (**Durable Objects → UserState**). The screenshots below are the evidence.

## Tests

`npm run typecheck` passes, and **450 of 450 tests pass in 38 files**. 32 of them are in the four new `test/state/` files, plus a new schema test and draft attacks added to the cross-tenant suite:

| File | Tests | What they prove |
| --- | --- | --- |
| `test/state/user-state.test.ts` | 4 | The object's name is `org:<orgId>:user:<userId>`, and two users get two separate objects |
| `test/state/draft-tools.test.ts` | 10 | Build a draft over several calls, preview, confirm, version checks, unknown products and customers |
| `test/state/rate-limit.test.ts` | 11 | **30 truly simultaneous `takeWriteSlot` calls give exactly 20 yes and 10 no**; 12 simultaneous `clear_draft` calls through `/mcp` with 5 slots left give exactly 5 successes; every tool that isn't read-only is limited; read tools never are |
| `test/state/draft-alarm.test.ts` | 7 | The alarm empties an idle draft, re-arms for a recently changed one, does nothing for an empty one, and survives the object being evicted from memory |
| `test/tool-schemas.test.ts` | new file | No tool schema uses `\p{...}` (the ChatGPT bug below) |
| `test/tenancy/cross-tenant.test.ts` | draft attacks added | Another company's user can't see, change or submit my draft |

The first full run had 8 tests time out at 30 seconds. Using step 12's settings (`maxWorkers: 4`, longer test and hook time-outs) fixed it; the tests were slow, not wrong. The tests use a limit of 1000 writes a minute so that ordinary tests aren't throttled; the rate-limit tests set their own.

## Screenshots: the evidence

### Claude (my company, shared database): building a draft over several messages

**`claude.png`**: I asked "Start a draft order for Data Darbar Stores (info@datadarbar.example)". Claude picked `start_order` and opened the order-form widget instead of `add_to_draft`. "Start an order" sounds like `start_order`, so this is the model's reading, not a bug. (Observation below.)

**`claude-add-products-draft.png`**: "Add 2 Oak Office Desks" called `add_to_draft`, and Claude carried the customer over from the previous message. "Also add 3 LED Desk Lamps, and set the order date to yesterday" called `add_to_draft` again with date 2026-12-18.

**`claude-draft-order-submission-and-review.png`**: "What's in my draft so far?" showed both lines and mentioned the 24-hour expiry. Claude also searched my **Gmail drafts**, because "draft" is ambiguous when Gmail is connected too. "Submit my draft" returned a priced preview: 3 × LED Desk Lamp at PKR 3,900 = 11,700 and 2 × Oak Office Desk at PKR 45,500 = 91,000, total **PKR 102,700**, with nothing saved yet.

**`claude-after-placing-new-draft-order.png`** and **`-2.png`**: after confirming, "Show my latest orders, and check my draft is now empty" called `view_draft` ("Your draft is empty") and the `list_orders` widget, with **#1125, 18 Dec, Data Darbar Stores, 5 units, Rs 102,700** at the top (125 orders).

**`claude-orders-after-clicking-next-page.png`**: page 2 of the widget (orders 21 to 40 of 125), so pagination still works.

### What it looked like inside the Durable Object (Cloudflare dashboard, Durable Objects, UserState)

**`durable-obj-per-org-and-user.png`**: the instance list shows two objects, one per company and user:
`org:AJkiup6S…:user:LfVai0zX…` (104 requests, my ChatGPT user) and `org:ARhx4gps…:user:ZseIZ9i1…` (62 requests, my Claude user). 216 requests, 0 errors. This is the tenant-isolation rule made visible: two people, two separate memories.

**`draft-cf-write-call-time.png`**: right after the first `add_to_draft`, the `draft` table has row 1 with `customer_lookup` `info@datadarbar.example`, `customer` Data Darbar Stores, `order_date` empty and `updated_at` 08:42:31.

**`draft-cf-update-call-time.png`**: after "set the order date to yesterday", the same row (still one row, never two) has `order_date` 2026-12-18 and a newer `updated_at` (08:48:12). The alarm moved with it.

**`draft-cf-products.png`** then **`draft-cf-products-new-product.png`**: `draft_lines` first has `oak office desk` (quantity 2, position 0), then also `led desk lamp` (quantity 3, position 1). The key is the lower-case name, so "LED desk lamp" and "Led Desk Lamp" land on the same line.

**`durable-obj-cf-write-call-time.png`** then **`durable-obj-cf-update-call-time.png`**: `write_calls` first holds row 1; a little later only row 2 is left. Row 1 was deleted because it was more than 60 seconds old. That's the rolling window working.

**`draft-table-after-submission.png`**: after the order was saved, the `draft` table is empty. The draft was cleared only after Neon committed.

**`write-calls-after-submission.png`**: `write_calls` holds only rows 3 and 4, the latest writes. Rows 1 and 2 had already aged out. The IDs keep climbing (that's `sqlite_sequence` at work), but the table only ever holds the last minute.

### Claude: the rate limit

**`claude-rate-limit-test-1.png`** and **`-2.png`**: "Clear my draft. Then call add_to_draft 25 times…". Claude ran 1 clear and 25 adds quickly. **19 adds succeeded and 5 failed.** The clear counted too: 1 + 19 = 20. The error was exactly the one in the code: *"Rate limit reached: each user can make at most 20 changes a minute, and you have made 20 in the last minute. Nothing was done. Wait 33 seconds (until 09:05:43 UTC)…"*. Claude didn't retry; it reported the failures.

**`claude-view-order-despite-rate-limit-works.png`**: while still limited, `view_draft` worked and showed 19 × Oak Office Desk. Reading is never blocked.

**`claude-order-placement-and-confirmation.png`**: "add 1 more oak office desk" made it 20. "Save the draft and place the order for Bismillah Furniture House" gave a preview of 20 × PKR 45,500 = **PKR 910,000**; "yes save it for 20-Dec-2026" saved **Order #1126**. The customer changed at submit time, which shows the draft follows the latest customer given.

**`claude-latest-order-after-new-draft.png`**: #1126, 20 Dec, Bismillah Furniture House, 20 units, Rs 910,000 (126 orders).

### ChatGPT (Tanveer Ahmad's company, dedicated database)

**`chatgpt.png`**: the connector in ChatGPT's tools menu (Stockroom MCP Step 11, beside Step 12), showing it's connected as a plugin.

**`chatgpt-1-add-draft.png`**: "add 5x Ceiling panel light for Lyallpur Lighting Co", then "add 2x LED Tube Light 4-pack". ChatGPT shows its own "Draft updated" badge.

**`chatgpt-2-view-draft.png`**: "what's in my draft so far?" shows Lyallpur Lighting Co, Ceiling Panel Light × 5, LED Tube Light 4-pack × 2, 7 units, and **Draft version 3**. ChatGPT shows the version number to the user; Claude kept it to itself.

**`chatgpt-3-draft-preview.png`**: "submit my draft for today" returned a preview marked **Awaiting confirmation**: 5 × PKR 8,800 = 44,000 and 2 × PKR 2,850 = 5,700, total **PKR 49,700**, "not been submitted yet", with a "Confirm and submit order" button.

**`chatgpt-4-draft-confirmed.png`**: "Yes, confirm and submit… version 3" saved **Order #1125** and said draft version 3 was cleared.

**`chatgpt-5-latest-orders.png`**: #1125, 20 Dec, Lyallpur Lighting Co, 7 units, Rs 49,700.

### ChatGPT: the rate limit

**`chatgpt-6-rate-limit-test-1.png`**: I asked ChatGPT to clear my draft, then call `add_to_draft` **30 times**, 1 × A4 Copy Paper Ream each, as separate calls, keep going after errors, and quote the first error. It "worked for 1m 19s" and reported **24 successful, 6 failed**, final draft quantity 24.

**`chatgpt-6-rate-limit-test-2.png`**: the first error, quoted exactly: *"Rate limit reached: each user can make at most 20 changes a minute, and you have made 20 in the last minute. Nothing was done. Wait 9 seconds (until 09:44:20 UTC), then call add_to_draft again with the same arguments. Tools that only read, such as view_draft and list_orders, still work meanwhile. Tell the user if they are waiting."* The draft check after it: A4 Copy Paper Ream × 24, customer not set, **draft version 28**. Why 24 and not 20 is explained in Observation 3.

**`draft-cf-products-after-chatgpt-rate-limit.png`**: the same draft inside the Durable Object: one line, `product_key` `a4 copy paper ream`, product `A4 Copy Paper Ream`. Every successful call added to the same line instead of making a new one. (How that key finds the product is explained in **How a product is found without an ID** below.)

**`chatgpt-6-rate-limit-test-3.png`**: after the minute passed, I asked "add 6x more (to complete those 30) for Jinnah Stationers, for today". One call: 24 + 6 = **30**, customer Jinnah Stationers, date 20 December 2026, **draft version 29**. So the limit was only a wait, nothing was lost, and the 6 refused calls changed nothing.

**`chatgpt-6-rate-limit-test-4.png`**: "submit my draft" gave the preview: 30 × PKR 1,600 = **PKR 48,000**, "Draft version 29. No order has been created yet." Then I confirmed version 29.

**`chatgpt-6-rate-limit-test-5.png`**: **Order #1126** saved for Jinnah Stationers, 30 × A4 Copy Paper Ream, PKR 48,000, "Order saved successfully. Draft cleared."

**`chatgpt-7-latest-orders-after-rate-limit.png`**: the orders list now has #1126, 20 Dec, Jinnah Stationers, 30 units, Rs 48,000 on top.

## Observations and abnormalities

**1. ChatGPT couldn't use the server at all at first ("We couldn't confirm the connection").** This also happened in step 10. The Cloudflare logs showed ChatGPT's requests for `server/discover` and `tools/list` getting **200 OK**, and then nothing: no tool call, no retry. So my server answered fine and ChatGPT rejected the answer on its side. The requests came from `Python/3.14 aiohttp`, so ChatGPT checks tool schemas with Python. One schema (the playbook's single-line rule) used the regex `\p{Cc}` ("any control character"). That's valid in JavaScript but Python's `re` module doesn't know `\p{...}` and fails with "bad escape \p". One bad pattern made ChatGPT throw away the **whole** tool list. I reproduced the error in Python, replaced the pattern with explicit ranges (`[^\u0000-\u001F\u007F-\u009F\u2028\u2029]`), and added a test that no schema contains `\p{`. After that ChatGPT connected. Lesson: write schema patterns that every client's regex engine understands, not just JavaScript's. (Step 12 still has the old pattern.)

**2. ChatGPT remembers its sign-in on its own servers.** Clearing browser cookies didn't change which user ChatGPT was signed in as. I had to delete the connector and add it again. The connector's label ("Usama's Stockroom MCP Step 11 account") is ChatGPT's wording, not the name of the user in my server. At first ChatGPT was connected to an older step's user (Saeed Ahmad's company); after re-creating it, it's Tanveer Ahmad's company (dedicated tier).

**3. Claude and ChatGPT pace "many calls" differently, and the rolling window shows it.**
- **Claude**, asked for 1 clear + 25 adds, fired them fast, all within seconds: exactly 20 got through (the clear + 19 adds) and 5 were refused, with "wait 33 seconds".
- **ChatGPT**, asked for 1 clear + 30 adds, made them one after another and took **1 minute 19 seconds**. **24 adds got through and 6 were refused**, even though the limit is 20, and its wait was only 9 seconds. That isn't a bug. Each call drops out of the count exactly 60 seconds after it was made. Because ChatGPT was slow, by the time it reached its 21st call the clear and the first adds were already more than 60 seconds old, which freed slots for more. ChatGPT never had more than 20 writes in any 60 seconds, which is exactly the rule.
- This is why the step asks for a unit test with **truly simultaneous** calls: a chat client can't prove the exact limit, because it controls the pace. The test (30 at once → exactly 20) can.
- The draft version shows every change: version 28 after the clear and 24 adds (it never goes back, even after a submit), 29 after adding 6 more.

**4. Claude's tool choice follows the words.** "Start a draft order" made Claude open `start_order` (the form widget from step 9), not `add_to_draft`. And "what's in my draft?" also made it search Gmail drafts, because Gmail was connected. Tool names and descriptions are prompts; two tools with similar words compete.

**5. Order numbers are per company.** Both companies have a #1125 and a #1126 today, with completely different contents. See **Tenant isolation** below for why that matters.

**6. Where each request leaves a mark.**
- **Durable Object (UserState):** every write adds a `write_calls` row (deleted after 60 s); every `add_to_draft` changes `draft` and `draft_lines`; a submit or `clear_draft` empties them.
- **Neon:** nothing changes until `submit_draft` is confirmed; then one order and its lines are added, under row-level security for my company.
- **D1:** sign-in only (users, companies, sessions). Nothing new is written by the draft tools.
- **KV (`TENANT_CACHE`):** the company settings, cached under `org:<orgId>:settings` for 5 minutes. The draft tools only read it.

## How a product is found without an ID

In `draft-cf-products-after-chatgpt-rate-limit.png` the draft line has no product ID, only `product_key` (`a4 copy paper ream`) and `product` (`A4 Copy Paper Ream`). So how does the order end up with the right product and price?

1. **When adding** (`add_to_draft`), the server calls `findProducts(db, orgId, names)` from `src/sales/create-order.ts`. It lower-cases and trims what the user typed and asks Neon:
   `SELECT product_id, name, lower(name) AS key FROM products WHERE org_id = $1 AND lower(name) = ANY($2)`.
   If nothing matches, the add is refused ("No product named … was found"). If it matches, the draft stores the lower-case key (so "a4 COPY paper ream" and "A4 Copy Paper Ream" land on the same line) and the real name, for showing to the user. The price is **not** stored.
2. **When submitting** (`submit_draft`), the server hands the draft to the existing `createOrder`, which runs `findProducts` **again**, inside the same Neon transaction that writes the order. That gives the real `product_id`, and the price is copied from the product's **current** `list_price` (PKR 1,600 here), never from the draft or the model.
3. Within a company, a product name is unique (`UNIQUE (org_id, name)` from migration `0004`), so the name works as a key. And because the query always filters by `org_id` (and row-level security does too), one company's "A4 Copy Paper Ream" can never match another company's.

Why do it this way? `createOrder` already took product *names* (that's how `create_order` works since step 5), so the draft reuses it unchanged, and the preview always shows today's price. The cost: the name is looked up twice, and if a product is renamed between adding and submitting, the submit fails with a clear error and the draft is kept. (See the improvements below.) The customer works the same way: `customer_lookup` keeps what was typed (an email or a name) and `findCustomer` resolves it to `customer_id` at submit time.

## Tenant isolation

**The rule:** every Durable Object is named from the verified company and user, `org:<orgId>:user:<userId>`, never from tool input. `durable-obj-per-org-and-user.png` shows two such objects. No draft tool takes a company or user ID. The cross-tenant suite, now with draft attacks, passes.

**My two test companies sit on different kinds of database:**

| Client | Signed in as | Company tier | Database |
| --- | --- | --- | --- |
| Claude | `usamahussain@example.com` (admin) | Shared | The shared Neon database through `HYPERDRIVE`, separated from other companies by row-level security on `org_id` |
| ChatGPT | `tanveerahmad@example.com` (admin) | Dedicated | Its own Neon database through `HYPERDRIVE_DEDICATED_1` |

**Today's orders prove they're separate.** Both companies placed an order #1125 and an order #1126 today, and the contents are completely different:

| Order | Claude company (shared) | ChatGPT company (dedicated) |
| --- | --- | --- |
| #1125 | Data Darbar Stores: 3 × LED Desk Lamp + 2 × Oak Office Desk, 5 units, **PKR 102,700** (dated 18 Dec) | Lyallpur Lighting Co: 5 × Ceiling Panel Light + 2 × LED Tube Light 4-pack, 7 units, **PKR 49,700** (20 Dec) |
| #1126 | Bismillah Furniture House: 20 × Oak Office Desk, **PKR 910,000** (20 Dec) | Jinnah Stationers: 30 × A4 Copy Paper Ream, **PKR 48,000** (20 Dec) |

What this shows:
- **Order numbers are counted per company** (`max(order_id) + 1 WHERE org_id = …`, under a lock per company), so the same number in two companies is expected, not a clash. Neither company saw the other's #1125 in its `list_orders` (`claude-latest-order-after-new-draft.png`, `chatgpt-7-latest-orders-after-rate-limit.png`).
- **Customers and products don't leak either.** Each company only has its own customers (Data Darbar and Bismillah vs Lyallpur and Jinnah) and its own catalogue (desks and lamps vs lights and paper). Each draft only accepted names from its own company.
- **The drafts were separate too.** Both drafts lived in different Durable Objects, one per company and user, so the Claude draft and the ChatGPT draft never touched each other.
- **And the tier doesn't matter to the tools.** The same `submit_draft` code saved one order into the shared database and the other into a dedicated database. The tenant router picked the database from the verified company; the tool never knew which.

## Improvements I would make next

These are ideas, not built in this step.

1. **Several drafts per user.** Today the object holds one draft (`draft` has a single row, `id = 1`). To allow several, give each draft a key: a `draft_id` column in `draft` and `draft_lines` (the primary key of `draft_lines` becomes `(draft_id, product_key)`), with a short label such as the customer name. `add_to_draft`, `view_draft`, `submit_draft` and `clear_draft` would take an optional `draft` name, and a new `list_drafts` would show them. Each draft gets its own `updated_at` and expiry, so the alarm would sweep all idle drafts, and there should be a cap (say 10 drafts per user). The draft name is the user's own label inside their own object, so it can't reach another user's drafts.
2. **Store the product ID (or SKU) as well as the name.** `findProducts` already returns `product_id`, and products have a unique `sku` since migration `0010`. Keeping it in `draft_lines` means a renamed product still submits correctly, and the key no longer depends on the name. Do the same for the customer: keep `customer_id` beside `customer_lookup`.
3. **Make product names unique regardless of case.** The constraint is `UNIQUE (org_id, name)`, which is case-sensitive, but the lookup is `lower(name)`. Two products named "Desk" and "desk" would make the lookup ambiguous. A unique index on `(org_id, lower(name))` closes that.
4. **Stop a double order if clearing fails after a save.** Store the `draft_version` (with the object's name) on the order as an idempotency key, with a unique index. A repeated confirm of the same draft version would then return the existing order instead of making a second one.
5. **Per-plan limits.** Move the write limit from one config value to the company's settings (cached in KV), so a bigger plan gets a bigger limit (fits step 20). Possibly limit `add_to_draft` separately from costly writes like `submit_draft`.
6. **A batch add.** `add_to_draft` could accept several lines in one call (it already takes a list of products). Telling the model so in the description would make "add 30 reams" one call instead of 30, which saves rate-limit slots.
7. **Clearer tool names.** "Start a draft" made Claude pick `start_order`, and "my draft" made it search Gmail. Wording the descriptions as "sales order draft" and pointing `start_order` at the draft tools for multi-message orders would help the model choose.

## Submission checklist status

- [x] Fork synced with the bootcamp repo (sync again before tagging)
- [x] All code for this step is in `step-11-durable-objects/`. Commit and push it in GitHub Desktop.
- [x] No secrets committed: `.dev.vars*` and `.env` are git-ignored.
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works
- [x] Tenant isolation: objects named `org:<orgId>:user:<userId>` from the token, cross-tenant suite passes
- [x] Works in Claude (screenshots above)
- [x] Works in ChatGPT (screenshots above, after the `\p{Cc}` fix)
- [x] Screenshots: `claude.png`, `chatgpt.png` and the numbered `claude-*`, `chatgpt-*` and dashboard screenshots are in, covering a draft built over several messages, submitted, and the rate-limit error in both clients. (`chatgpt.png` itself only shows the connector in ChatGPT's menu; the draft and rate-limit evidence is in `chatgpt-1` to `chatgpt-7`.)
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection, below
- [x] Tag `step-11-done` and push it (GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submit, or update my response in, the form

## Reflection

- _What I learned_: In this step I learnt what durable objects are and how they let a user create their order in steps while maintaining consistency and isolation. I also learnt about ChatGPT's tool formatting and how it is different from Claude.
- _What was hard, and how I got past it_: The hardest thing was the ChatGPT bug due to which it could not load tools even though the logs showed 200 response when loading the tools. Also following the entire flow of a request for draft addition and draft saving was a bit demanding congnitively. 
- _What I will learn next on my own_: Next I will learn about durable objects in a bit more detail using the documentation. Also I will move on to queues.
