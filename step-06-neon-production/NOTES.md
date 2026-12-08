# Step 06 notes

Live `/mcp` URL: https://learn-mcp-step-06.usamahussain.workers.dev/mcp

## Branches and roles

| Neon branch | Made from | Used by | Signs in as |
| --- | --- | --- | --- |
| `step-06` (production) | `step-05` | The deployed Worker, through Hyperdrive config `learn-mcp-step-06` | `stockroom_connector` |
| `step-06-dev` | `step-06` | `npm run dev`, through the Hyperdrive local connection string in `.env` | `stockroom_connector` |
| Throwaway test branch | The project's default branch | `npm test`, deleted after each run | The owner migrates, then the Worker runs as `stockroom_connector` |

There are two roles:

- **The owner** (`neondb_owner`) owns the tables and runs `db:migrate:*` and `db:seed:*`. Its strings live only in `.dev.vars.step-06-dev` and `.dev.vars.step-06`, which the Worker never sees.
- **The connector** (`stockroom_connector`, `db/migrations/0005_connector_role.sql`) is the only role the Worker uses. It can `SELECT`, `INSERT`, `UPDATE` and `DELETE` rows in the five business tables. It can't `TRUNCATE`, can't create, alter or drop anything, and can't read `schema_migrations` or `staging`. It has `NOBYPASSRLS`. `test/connector-role.test.ts` checks all of this from Postgres itself, and fails if `rolbypassrls` is ever true.

The connector is made in SQL, not in the Neon console. Neon gives a role made in the console, the API or neonctl membership of `neon_superuser`, which brings `BYPASSRLS`, and that role would skip every row-level security policy.

## What pooling changes

Without Hyperdrive, every tool call opened a brand-new connection from the Worker to Neon: a TCP handshake, a TLS handshake and a Postgres sign-in. That's several round trips to the database's region before the first query, and then the connection is thrown away. Under load, many short calls each holding their own connection could also run Neon out of connections.

With Hyperdrive, the Worker's `pg` Client connects to Hyperdrive, which runs close to the Worker. Hyperdrive keeps a small pool of warm connections open to Neon, near the database, and lends one out for each transaction. The per-request handshakes become short local hops, and Neon sees a few long-lived connections instead of one per request.

The code barely changes. It still opens one Client per request and closes it at the end (book lesson 17.4), but closing is now cheap, because the real connection stays in Hyperdrive's pool.

The pool works in transaction mode: a pooled connection can serve another request as soon as a transaction ends. So nothing may rely on session state such as `SET` or session-level advisory locks. That is why the company will be set with `set_config('app.tenant_id', $1, true)`. The `true` makes it last for one transaction only, so it can't stay behind on a connection that the next company's call reuses (book lesson 19.9).

## Why query caching is off

Hyperdrive can cache the results of read queries, keyed on the SQL text and its parameters. The company, though, isn't in the query. It's in `app.tenant_id`, set earlier in the same transaction. Company A and company B can therefore send the identical query, for example `SELECT * FROM orders ORDER BY order_date DESC LIMIT 20`. The cache would see one key, answer B from A's cached result, and B would see A's orders, even though row-level security is correct in the database. The cached answer never reaches the database, so no policy runs on it.

So the config is created with `--caching-disabled`. Check that it stays off with `npx wrangler hyperdrive get <id>`: caching should show as disabled.

## Row-level security

`db/migrations/0006_row_level_security.sql` turns on and forces row-level security on all five business tables. Each table gets one policy for every role:

```sql
USING      (org_id = current_setting('app.tenant_id', true))
WITH CHECK (org_id = current_setting('app.tenant_id', true))
```

With no company set, `current_setting(..., true)` is NULL, so a query sees nothing and can write nothing. It fails closed.

- **One way in.** Every tool reaches Neon through `forTenant(caller, fn)` (`src/db/for-tenant.ts`). It opens a transaction, runs `set_config('app.tenant_id', $1, true)` with the company from the verified token, runs the tool's queries and commits, or rolls back if anything throws. `inTenant` and `withTenant` (`src/db/tenant.ts`) do the same thing for the Node scripts.
- **The owner too.** `FORCE` applies the policy to the table owner, so the seed script sets the company the same way: it acts for `org_demo` to read the sample, then for your company to write it. Neon's owner role also has `BYPASSRLS` and would skip the policy, so the script still keeps `WHERE org_id = $1` on every read. Without that filter, my first try copied every company's rows.
- **Migrations.** These run as the owner with no company set. A future migration that changes business rows must set `app.tenant_id` inside the file itself.

### The gaps row-level security doesn't cover (book lesson 19.10)

| Gap | How it's closed | Checked by |
| --- | --- | --- |
| A "not found" that reveals another company's row | `create_order` gives the same message whether the customer or product is missing or belongs to another company. No other tool looks rows up by key. | `test/data-matrix.test.ts` |
| `TRUNCATE` (row-level security doesn't apply to it) | Revoked from PUBLIC, from the owner and from `neon_superuser`. The connector never had it. | `test/rls-gaps.test.ts` |
| `SECURITY DEFINER` functions, views that aren't `security_invoker`, materialized views | There are none. New functions are no longer executable by PUBLIC by default, and a test fails if the connector can reach any of them. | `test/rls-gaps.test.ts` |
| Hyperdrive caching | Off (see above). | `npx wrangler hyperdrive get <id>` |
| Rows in logs and errors | `safeLogFields` logs only the SQLSTATE code, the constraint and the table for data and constraint errors. The model only ever gets "try again". | `test/rls-gaps.test.ts` |
| The company coming from tool input | No tool takes a company. It comes only from the token. | Every tool test |

### Which check catches which bug

I planted three bugs, one at a time, ran the tests, then removed each one.

| Planted bug | Data matrix (`test/data-matrix.test.ts`) | Query check (`test/query-check.test.ts`) |
| --- | --- | --- |
| 1. The `orders` policy with `WITH CHECK (true)` | **Caught.** "can't insert a row for B" fails, and so does "with no company set … can write nothing": an insert with no company set was committed. `rls-gaps` also catches it, because the policy no longer matches. | Not its job |
| 2. `list_orders` querying with `withDb` instead of `forTenant` | **Caught.** "list_orders pages through A's orders only" fails with `expected 0 to be 124`: with no company set, the tool sees nothing. | Not its job |
| 3. `get_sales_summary` with no `org_id` in its `WHERE` | **Not caught.** Every matrix test passes, because row-level security still hides company B's rows. | **Caught.** "get_sales_summary by month, product, customer" fail with "salesSummary doesn't filter by org_id itself". |

**Why bug 3 needs its own check.** The matrix tests behaviour through the policy, so it can't see a query that leans on the policy alone. That query is still one mistake away from a leak: a policy dropped in a later migration, a role with `BYPASSRLS`, or a script run as the owner, as the seed script showed.

The query check runs every tool query twice for company A, with company B's data in the same tables:

1. As the Worker runs it: the connector, inside A's transaction.
2. As the test branch's owner, which bypasses row-level security, so only the query's own filter stands between A and B's rows.

The two answers must be identical. The check needs an owner with `BYPASSRLS`. Neon's owner has it; if yours doesn't, the test says so.

## create_order asks first

In my first test in claude.ai, "Record an order for info@datadarbar.example: 2 Oak Office Desks and 3 LED Desk Lamps" saved order #1125 straight away. The description asked the model to confirm first, and Claude took the complete request as my confirmation.

Now confirming is part of the tool:

- **The first call is a preview.** A call without `confirmed: true` runs exactly the same code as a real order: every check, today's catalog prices, and the same transaction. It then rolls the transaction back (`forTenant(..., "rollback")`). It returns `status: "preview"`, with no order number, and text that starts "PREVIEW, NOT SAVED" and tells the model to ask the user.
- **Only `confirmed: true` saves.** It returns `status: "created"` with the order number. `test/create-order.test.ts` checks that a preview saves nothing, that a bad preview fails exactly like a bad order, and that the confirmed order matches the preview.

**The limit.** The server can't tell whether a person really said yes: a model could send `confirmed: true` on its first call. The description tells it not to, which is a request, not a guarantee. Step 16 closes this properly with elicitation: the client itself asks the user, and a sealed `requestState` ties the confirmation to the same company, user and order.

## Testing in Claude and ChatGPT

> **Important: I deleted my two test orders from production.** The tests below wrote two real orders to the `step-06` branch, which is the branch this step is graded on: #1125 (Data Darbar Stores) and #1126 (Crescent Office Mart), both dated 2026-12-08. I deleted them in the Neon SQL editor with `DELETE FROM orders WHERE order_id IN (1125, 1126)`. Their order lines went with them, because `order_items` references `orders` with `ON DELETE CASCADE` (migration 0004). My company is back to the 124 sample orders.
>
> **The screenshots in the first table were taken before that deletion.** So they still show #1125 and #1126, totals of 126 orders and PKR 5,516,080, and 17 Oak Office Desk orders. The screenshots under [After the deletion](#after-the-deletion) were taken afterwards, in both clients, and show the current figures: 124 orders, 707 units and PKR 5,334,580 (PKR 102,700 + 78,800 less), with 15 Oak Office Desk orders.

All screenshots were taken against the deployed Worker, signed in as the seeded company. The sample data has orders dated up to 29 December 2026, after the 8 December test date. Both clients noticed this. It comes from the step 5 sheet, not from a bug.

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | "Show me our latest orders": `list_orders` returns the first page, newest first, with "124 in total" from `matching_orders`. This was before my test orders. Claude flags the December orders dated after today. |
| `claude-page-2.png` | "next page": Claude passes the `next_cursor` back (the long `eyJ…` string in the tool call) and gets orders #1105 to #1114. The page carries on straight after #1115 from page 1, with no gaps or repeats. That is keyset pagination at work. |
| `claude-2-place-order.png` | The confirmation flow. The first `create_order` call returns a priced preview, marked "not been saved yet", total PKR 78,800. Only after "yes, go ahead and save it" does the second call, with `confirmed: true`, save order #1126. |
| `claude-3-invalid-quantity.png` | "Create the same order but with 0 Mobile Pedestal Drawer": Claude read the tool's schema (quantity must be at least 1), dropped the drawer itself and showed a new preview. It didn't send the 0. So the server's own refusal isn't shown here; `test/create-order.test.ts` covers it ("refuses bad input before touching the database"). Claude also says, correctly, that this would be a new order and that #1126 stays. |
| `claude-sales-summary-1.png`, `claude-sales-summary-2.png` | "Summarize our sales by month for 2026": `get_sales_summary` by month gives 12 rows, PKR 5,516,080 from 126 orders (124 sample orders plus test orders #1125 and #1126). Claude's line "December covers only the first 8 days" is its own guess: December's 9 orders include the future-dated sample orders. |
| `chatgpt.png` | In ChatGPT, "Which orders included the Oak Office Desk?" uses `list_orders` with the product filter: 17 orders, including #1125 and #1126. "Who are our top 5 customers, and how much is everyone else worth together?" uses `get_sales_summary` by customer with top 5. The "everything else" row answers the second half: 7 customers, PKR 2,500,440. ChatGPT drew the chart from that. |
| `chatgpt-2-sales-summary.png` | The same monthly summary in ChatGPT, with the same totals as in Claude (PKR 5,516,080, 126 orders, 715 units). Both clients get the same numbers from the same tool. |
| `cloudflare-hyperdrive-metrics.png` | The proof that the requests went through Hyperdrive, explained below. |

### After the deletion

I asked the same questions again once #1125 and #1126 were gone. These screenshots are the evidence that the deletion worked and that both clients see it.

| Screenshot | What it shows |
| --- | --- |
| `claude-after-deletion.png` | "Summarize our sales by month for 2026" again. `get_sales_summary` now gives PKR 5,334,580 from 124 orders and 707 units. Claude compared it with the earlier answer by itself: only December changed, from PKR 467,350 (9 orders) to PKR 285,850 (7 orders, 24 units), so PKR 181,500 is no longer counted. January to November are identical. |
| `claude-total-num-orders-after-deletion.png` | "How many total number of orders do we have?": `get_sales_summary` gives 124 orders, 707 units and PKR 5,334,580. |
| `chatgpt-after-deletion.png` | In ChatGPT, "How many total orders do we have, and how many in December?": 124 orders in total and 7 in December. ChatGPT gets the same numbers as Claude from the same tool. |

**Before and after, side by side:**

| | Before (with #1125 and #1126) | After the deletion | Difference |
| --- | --- | --- | --- |
| Orders | 126 | 124 | −2 |
| Units | 715 | 707 | −8 |
| Revenue (PKR) | 5,516,080 | 5,334,580 | −181,500 |
| December orders | 9 | 7 | −2 |
| December units | 32 | 24 | −8 |
| December revenue (PKR) | 467,350 | 285,850 | −181,500 |
| January to November | | unchanged | 0 |

The difference matches the two test orders exactly: 2 orders, 8 units and PKR 102,700 + 78,800 = 181,500, all dated in December. Nothing else moved, so the delete removed only my test orders and the cascade took their order lines with them.

### What the Hyperdrive metrics show

- **Queries: 79.** Every query the Worker sent in the last 24 hours went through Hyperdrive config `learn-mcp-step-06`.
- **Hit 0, Miss 0.** The cache was never consulted, so no query was ever answered from a cache. That's what `--caching-disabled` should do.
- **Transaction 56.** Queries inside a transaction are never cached. Every tool call runs in a `forTenant` transaction.
- **Cache disabled 13 and Uncacheable 10.** These are the other queries: the cache being off, and writes and `set_config`, which can't be cached anyway.
- **Result bytes: Cached 0 B, Uncached 16.36 kB.** Nothing was served from a cache, and the answers stay small (pages and summaries, not whole tables).
- **Latency: query 6 ms, connection 0 ms.** The connection is already open in Hyperdrive's warm pool, so the Worker pays nothing to connect.
- **Connection pool: 2.3 open connections, 0.7 waiting clients.** These are averages over the period, against a ceiling of 20 (the config's `origin_connection_limit`). Clients sometimes wait because `forTenant` holds one connection for a whole transaction.
- **Errors: 1.** It was a `get_sales_summary` call that timed out on 8 December, most likely Neon's compute waking up after scaling to zero. The tool returned its "try again in a moment" message. I left it, since it's how a scale-to-zero database behaves and not a fault in the server.

**Reflection** 

_What I learnt_ : Row level security, why its important and what purpose does Hyperdrive serve.

_What was hard and how I got past it_: The hard part was why we were using Hyperdrive's connection pooling. I got past it by asking Claude several questions, and how it keeps two "local" processes, one close to the Worker and the other close to pools in Neon server; thus circumventing the repeated TCP, TLS and login handshakes on each roundtrip in the absence of Hyperdrive connection pools.

_What I will learn next_: The next step is multi-tenancy. 