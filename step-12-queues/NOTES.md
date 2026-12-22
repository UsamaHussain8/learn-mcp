# Step 12 notes: Queues (background bulk imports)

**Live MCP URL:** https://learn-mcp-step-12.usamahussain2.workers.dev/mcp

> 🏬 **Stockroom's ask:** let a company admin load hundreds of orders from a spreadsheet in one go, without the chat hanging, and tell them exactly which lines failed and why.

## The story in one paragraph

Until step 11, every tool did its whole job inside one request. That works for one order, but not for a spreadsheet of 600 orders: the chat would wait, the Worker could hit its time limit, and one database hiccup halfway through would leave a mess. So in this step the server learned to **hand work off**. When an admin says "import this CSV", the tool `bulk_import_orders` checks the file, records the import in Neon, cuts the rows into small **messages** and drops them on a **Cloudflare Queue**. It answers straight away with an `import_id`. Then, in the background, the same Worker's **queue consumer** picks the messages up one by one, saves the orders, writes down every line as *done* or *failed* (with a reason), and keeps a progress count. The user asks `get_import_status` at any time to see how far it has got. If the database is down for a while, a message is retried, and if it keeps failing it goes to a **dead-letter queue (DLQ)**, whose own consumer marks its lines as failed so the import still finishes. And because the work can run long after the click, the consumer **re-checks the person's role before every message**: if they were removed or demoted in the meantime, the import stops.

## What I added, at a glance

| Added | What it is | Why it's here |
| --- | --- | --- |
| `bulk_import_orders` tool | Takes a CSV of orders (admins only), queues it, and returns an `import_id` straight away | Load many orders without making the chat wait |
| `get_import_status` tool | Read-only: lines saved, failed (with reasons), waiting, and whether it's finished | The user can follow the import and fix the bad lines |
| Import queue `learn-mcp-step-12-order-imports` | A Cloudflare Queue. Producer: the tool. Consumer: this same Worker's `queue()` handler | Moves the slow work out of the request |
| Dead-letter queue `learn-mcp-step-12-order-imports-dlq` | Where a message goes after it fails every retry, with its own consumer | A message that can't be saved isn't lost silently, and the import still finishes |
| Neon tables `imports` and `import_rows` (migrations `0013`, `0014`) | One row per import, and one row per CSV line handled | Progress, failure reasons, and making the consumer idempotent |
| Run-time authority check | `currentRole()` in `src/tenant/tenant.ts`, called by the consumer before each message | A person removed or demoted mid-import can't keep writing |
| New tests | `test/imports/` (CSV parsing, the consumer, both tools) and more cross-tenant cases | Proof for retries, duplicates, demotion and removal, not just screenshots |

**Technology new in this step:** Cloudflare Queues (a producer binding, two consumer triggers, retries with back-off and a dead-letter queue). Everything else was already there: Better Auth and D1 for sign-in, Neon through Hyperdrive with row-level security, the tenant module (step 7) and the `UserState` Durable Object (step 11).

## The major code changes 

If you only read six pieces of code, read these. They carry almost every feature and every result in this step and represent the 20% of the changes that drive 80% of the results.

| # | Function | File | What it does, in one breath |
| --- | --- | --- | --- |
| 1 | The `bulk_import_orders` handler | `src/tools/bulk-import-orders.ts` | **The producer.** Rate limit, admin check, parse the CSV, cut it into messages, record the import in Neon *first*, then `sendBatch` the messages onto the queue, and answer with the `import_id` |
| 2 | `batchByOrder(rows)` | `src/imports/csv.ts` | Cuts the rows into messages of at most 50 rows **without ever splitting one order's lines across two messages** |
| 3 | `handleImportBatch(batch)` | `src/imports/consumer.ts` | **The consumer's front door.** For each message, one after the other: check its shape, process it, then `ack` (done) or `retry` (try later) |
| 4 | `processImportMessage(m)` | `src/imports/consumer.ts` | One message, in one Neon transaction: lock the import, re-check the person's role, skip lines already recorded, save the good orders, record every line, update the counts |
| 5 | `saveOrders(db, orgId, orders)` | `src/imports/consumer.ts` | Saves each order inside its own `SAVEPOINT`, so one bad order rolls back alone and the rest of the message still saves |
| 6 | `updateProgress(db, orgId, importId)` | `src/imports/consumer.ts` | Recounts done and failed lines, and flips the import to `finished` when they add up to the total |

Everything else (the DLQ handler, the status tool, the store helpers) is built around these six.

## The files, and what each important method does

### The producer side

| File | Method | What it does |
| --- | --- | --- |
| `src/tools/bulk-import-orders.ts` | `registerBulkImportOrders(server, tenant)` | Registers the tool with Zod schemas and its annotations: not read-only, not destructive, **not idempotent** (the same file sent twice is two imports) |
| | the handler | 1. `checkWriteLimit` (one call per import, however many rows). 2. `tenant.role !== "admin"` gives `403 Forbidden: only company admins can import orders`. 3. `parseImportCsv` and `batchByOrder`. 4. `recordImport` in Neon. 5. `sendBatch` in groups. 6. Logs `import_queued` and returns `import_id`, `rows`, `orders` and `messages` |
| | `sendGroups(messages)` | Splits the messages into sends of at most 100 messages or 200 KB, under Cloudflare's limit of 100 messages and 256 KB per `sendBatch`. A 2,000-row import is about 40 messages, so in practice it is **one send** |
| `src/imports/csv.ts` | `parseImportCsv(text)` | Checks only the **shape** of the file: the header `order_ref,order_date,customer,product,quantity`, the size limits (2,000 rows, 200,000 characters, 1,000 per line) and closed quotes. It keeps each row's CSV line number. Whether a row makes sense is the consumer's job, so one bad row never rejects the whole file |
| | `batchByOrder(rows, 50)` | Groups rows by `order_ref` (ignoring case), then fills messages of up to 50 rows, whole orders only. An order with more than 50 lines is refused up front |
| `src/imports/messages.ts` | `ImportMessageSchema`, `IMPORT_LIMITS` | The shape of one message: the **tenant envelope** (`orgId`, `userId`, `requestId`), the `importId`, the `part` number and the rows. The producer builds every message through this schema, so it can never send one the consumer would refuse |
| `src/imports/store.ts` | `recordImport`, `markImportFailed` | Inserts the `imports` row (status `queued`). If sending to the queue fails, the import is marked `failed` so any messages that did get through are skipped |

### The consumer side

| File | Method | What it does |
| --- | --- | --- |
| `src/index.ts` | `queue(batch)` | The Worker's queue entry point. `batch.queue` says which queue the batch came from, so it goes to `handleImportBatch` or `handleDeadLetterBatch` |
| `src/imports/consumer.ts` | `handleImportBatch(batch)` | Goes through the messages **one at a time**. A malformed message is acked and dropped. A thrown error means `msg.retry()` with `retryDelay(attempts)`. Anything else means `msg.ack()` |
| | `processImportMessage(m)` | Described above. Returns `saved`, `refused` or `dropped`, and **throws only for errors worth a retry** |
| | `lockImport(...)` | `SELECT … FROM imports … FOR UPDATE`: two messages of one import take turns on its counts. Under row-level security, another company's import is simply "not found" |
| | `currentRole(...)` (from `src/tenant/tenant.ts`) | Reads the person's role from D1 **now**, not from when the import was queued |
| | `mayImport(role)` | Only `admin` may keep importing. Otherwise the import is set to `refused`, with a reason the user can read |
| | `recordedRows(...)` | Finds lines of this message that are already recorded, so a redelivered message never saves an order twice |
| | `planOrders(rows, today)` | Checks each line (date real and not in the future, quantity a whole number from 1 to 999,999, all five columns present) and groups lines into orders. **If one line of an order is wrong, every line of that order fails**, so no order is half saved |
| | `saveOrders(...)` | Each order in its own `SAVEPOINT` through the existing `createOrder` (unknown customer or product gives a failed line, not a crash) |
| | `isDataError(err)` | Postgres errors of class 22 or 23 (bad value, constraint) are the data's fault, so the line fails and is **not** retried |
| | `recordRows(...)` and `updateProgress(...)` | Writes one `import_rows` row per line and recounts the import |
| | `retryDelay(attempts)` | 30 s, 60 s, 120 s, … at most 5 minutes |
| | `handleDeadLetterBatch` and `processDeadImportMessage` | The DLQ consumer: records every not-yet-recorded line of a dead message as failed ("Not saved: this line's batch failed every retry… Import this line again"), so the import can finish |

### The status tool, and the smaller changes

| File | What changed |
| --- | --- |
| `src/tools/get-import-status.ts` | Read-only and idempotent. It shows **only imports the signed-in user started**. A colleague's import ID, another company's, or a made-up one all get the same "not found". Failed lines come 10 at a time with a cursor (`failures_after_row`), plus `common_reasons` when there are many, so a big import doesn't flood the model's context |
| `src/imports/store.ts` | `readImport`, `readFailedLines`, `commonFailureReasons`: the queries behind the status tool |
| `src/tenant/tenant.ts` | The role lookup was pulled out of `resolveTenant` into `currentRole()`, so a request and the background consumer use the **same** check |
| `src/server.ts` | Registers the two new tools. The server name is now `learn-mcp-step-12` |
| `cloudflare.config.ts` | The `ORDER_IMPORTS` producer binding and two `triggers.queue` consumers. The import queue has `maxBatchSize 10`, `maxBatchTimeout 5`, `maxRetries 3`, `maxConcurrency 5` and the DLQ. The DLQ consumer has `maxBatchSize 10` and `maxRetries 3` |
| `db/migrations/0013_order_imports.sql`, `0014_import_rows.sql` | The two new tables, both with row-level security forced on `org_id` exactly like every business table. `import_rows` is insert-only (no UPDATE or DELETE grant), so a recorded line is final |
| `src/playbook/playbook.ts` | Carries step 11's ChatGPT fix: the single-line pattern uses explicit character ranges, not `\p{Cc}` |

## Following one request: the happy path

Here is the import `efc22e7a…` (196 lines) from Claude, as it really happened, with the screenshot for each moment.

| # | What happens | Where it leaves a mark | Evidence |
| --- | --- | --- | --- |
| 1 | In Claude I ask to import a CSV. Claude calls `bulk_import_orders` with the file text | One HTTP `POST /mcp` to the Worker | Log, 22:57:53 PKT |
| 2 | The tenant module verifies the token and re-reads my role in **D1** (`member` table): admin | D1 is read, nothing is written | — |
| 3 | `checkWriteLimit` asks my **UserState Durable Object** for a write slot | The DO's `write_calls` table gets one row. It was a new DO on the dev Worker, so the row is **id 1** | `write_calls` row at 10:57 PM, id 1 |
| 4 | The CSV is parsed (196 rows) and cut into **4 messages** of 48 or 49 rows | — | — |
| 5 | `recordImport` writes the import to **Neon** *before* anything is sent | `imports`: one row, `status queued`, `rows_total 196`, `messages_total 4`, `rows_done 0` | `import_rows_table_queue_paused.png` |
| 6 | One `sendBatch` puts all 4 messages on the queue | The queue: **4 writes**, backlog 4 | `imports-queue-billable-operations.png`, `imports-queue-filled-with-orders.png`, `import-queue-messages-list.png` |
| 7 | The tool answers at once with the `import_id`, and logs `import_queued` (`rows 196, messages 4`) | Workers logs | `filling-up-imports-queue-producer.png` |
| 8 | The queue was paused, so the messages wait. `get_import_status` says queued: 0 saved, 0 failed, 196 waiting | — | `claude-passed-import-queue.png` |
| 9 | I resume the queue. The consumer gets **one message per call** (the dev Worker's setting) and saves it in one Neon transaction | `orders` and `order_lines` gain the new orders. `import_rows` gains one row per line. `imports` becomes `running` | `imports-queue-importing-messages.png` (three consumer calls, 00:50:06, 00:50:21, 00:50:37 PKT) |
| 10 | Each call logs `import message saved` (part 1: 48 done, 1 failed; part 2: 48, 2; part 3: 48, 1) and acks | The queue backlog goes 4, 3, 2, 1 | `billable-operations-backlog-time.png` |
| 11 | `get_import_status`: still running, 144 of 196 saved, 4 failed, 48 waiting, with each failed line, its order and a fix | — | `claude-import-status.png` |
| 12 | The last message (part 4) is saved the next day (48 done). Done + failed reaches 196, so the import becomes `finished` | `imports.status = finished`, `finished_at` set | Log, 22 Dec 14:12 UTC |

**What did *not* change:** KV is not touched by imports at all (it only caches company settings). D1 is only read, for the role. Nothing is written to D1.

## The screenshots: the evidence

### Claude, on the dev Worker (my company, shared database)

| Screenshot | What it shows |
| --- | --- |
| `claude-passed-import-queue.png` | `get_import_status` for `efc22e7a…` while the queue was paused: queued, 196 lines, none saved, none failed. Claude also says it won't send the file again, because that could make duplicate orders (the tool's description tells it so) |
| `claude-import-status.png` | Mid-import: **144 of 196 saved, 4 failed, 48 waiting**. The four failed lines, each with a reason and a fix: line 40 (D-020) unknown customer `nobody@unknownshop.example`, line 71 (D-036) unknown product "Golden Throne", line 98 (D-050) the date 2026-02-30 doesn't exist, line 137 (D-070) quantity 0 |

### ChatGPT, on the graded step 12 Worker (Usman Asad's company, dedicated database)

| Screenshot | What it shows |
| --- | --- |
| `chatgpt.png` | "@ Stockroom MCP Step 12, use bulk_import_orders… pass the CSV exactly as written… don't fix any line". The CSV has 18 lines (IMP-001 to IMP-014), several broken on purpose |
| `chatgpt-import-queued.png` | **Import queued**: import `ea1d5f90…`, 18 CSV rows, 15 distinct order references, **1 queue message** (18 rows fit in one) |
| `chatgpt-import-status.png` and `chatgpt-import-status-2.png` | **Finished: 9 saved, 9 failed**, each with its reason: unknown customer (IMP-008), unknown product (IMP-009), date 2026-13-02 invalid (IMP-010), quantity -3 (IMP-011), date in the future (IMP-012), quantity "two" (IMP-013, **both** of its lines fail, because one bad line fails the whole order), a missing order reference (line 18), only four values (IMP-014) |
| `chatgpt-import-not-found.png` | ChatGPT, signed in as a different user, asks for Claude's import `efc22e7a…`. **"No import was found among the imports you started."** The same answer a made-up ID gets, so it gives nothing away |

### ChatGPT as Shaharyar, on the dev Worker: the mid-run demotion

| Screenshot | What it shows |
| --- | --- |
| `chatgpt-import-forbidden-member.png` | First, while Shaharyar was still a **member**, he tried the 18-line CSV: **Import refused, 403 Forbidden**, "No orders were imported." The server refused before reading the file. The list of "invalid entries" in the reply is ChatGPT's own reading of the CSV, not something the server checked, and it is partly wrong: IMP-013's problem is the quantity "two", not a blank reference |
| `chatgpt-bulk-import-second-account.png` | Shaharyar, an admin at that moment, attaches `bulk-import-large.csv`: **601 lines, 238 orders, 13 queue messages**, import `16d4049e…` |
| `chatgpt-get-import-status.png` | Part-way through: 49 saved, 0 failed, 552 pending, running |
| `role-revoked-logs-cloudflare.png` | The Workers log for **part 5**, after Shaharyar was demoted to member: `"step": "import message refused"`, `"kind": "refused"`, `"reason": "Stopped: the person who started this import is no longer a company admin. Lines saved before this stay saved."`, `attempts 1`, `eventType queue`, `batchSize 1` |
| `chatgpt-member-access-revoked-midrun.png` | `get_import_status`: **Refused, import stopped**. 191 saved, 5 failed (rows 65 and 192 with date 2026-02-30; rows 133 to 135 with the unknown product "Diamond Paperclip"), **405 not processed**, refused at 2026-12-22 15:37:13 UTC |

### The queue and the logs in the Cloudflare dashboard

| Screenshot | What it shows |
| --- | --- |
| `filling-up-imports-queue-producer.png` | Observability, filter `event = "import_queued"`: one event at 22:57:53 PKT with `messages 4, rows 196`, the `importId`, `orgId` and `userId`. This is the **producer** (an ordinary `fetch` request, not a queue event) |
| `imports-queue-billable-operations.png` | The dev import queue's Billable Operations: **Writes 4**, one per message sent |
| `imports-queue-filled-with-orders.png` | `npx cf queues metrics get …`: `backlog_count 4`, `backlog_bytes 20288` (about 5 KB per 50-row message) |
| `import-queue-messages-list.png` | The queue's **List messages**: four messages of the same `importId`, `part` 1 to 4, starting at CSV rows 2, 51, 101 and 150. Each message is one block of whole orders |
| `import_rows_table_queue_paused.png` | Neon `imports` while the queue is paused: `status queued`, `rows_total 196`, `messages_total 4`, `rows_done 0`, `rows_failed 0`. `import_rows` is still empty, because a line is only recorded when its message is processed |
| `imports-queue-importing-messages.png` | Observability, filter `$workers.eventType = "queue"`: three consumer calls 15 seconds apart. Each shows twice: Cloudflare's own invocation row ("info", the queue name) and our `import message saved` line just below it |
| `billable-operations-backlog-time.png` | Writes 4 and Reads 16 (the dashboard's "List" button counts as reads too), **Backlog 4**, and consumer **lag time ~1,010 seconds**: how long the messages waited while the queue was paused |

## Which account and which database each client uses

| Where | Client | Signed in as | Company | Tier and database |
| --- | --- | --- | --- | --- |
| Graded Worker `learn-mcp-step-12` | Claude | `usamahussain00@example.com` (admin) | usama hussain's company | **Shared**: the step-12 Neon branch through `HYPERDRIVE`, separated by row-level security. Import `3d81c408…`: 14 lines, 9 saved, 5 failed |
| Graded Worker `learn-mcp-step-12` | ChatGPT | `usmanasad01@example.com` (admin) | Usman Asad's company | **Dedicated**: its own Neon database through `HYPERDRIVE_DEDICATED_1`. Import `ea1d5f90…`: 18 lines, 9 saved, 9 failed |
| Dev Worker `learn-mcp-step-12-dev` | Claude | `usamahussain@example.com` (admin) | Usama Hussain's company | **Shared**: the step-12-dev Neon branch through the dev `HYPERDRIVE` |
| Dev Worker `learn-mcp-step-12-dev` | ChatGPT | `shaharyar@example.com` | Usama Hussain's company (and his own, made at sign-up) | Same shared step-12-dev database as above |

I checked who made each call in the logs: the step 12 imports came from `Claude-User` and `openai-mcp/1.0.0`. Both Workers use the **same D1 sign-in database** (`learn-mcp-step-12-auth`), so the same logins work on both.

## Why a dev Worker, and why Shaharyar

**The dev Worker.** On the graded Worker, the queue emptied in a second or two, so there was nothing to watch. I wanted to pause the queue, see the backlog, watch messages go one by one, and try failures, all **without touching step 12's graded data**. So, for testing only, `cloudflare.config.ts` got a second target, used by `cf deploy --mode dev`:

| Dev resource | Why it was separate |
| --- | --- |
| Worker `learn-mcp-step-12-dev` (its own URL and connector, "Stockroom MCP Step 12 Dev") | Test freely while the graded Worker stays as submitted |
| Neon branch `step-12-dev` with its own Hyperdrive configs (shared and dedicated) | Test orders never land in step 12's data. I created the branch, ran the migrations and seeded my company myself |
| Its own KV namespace and its own two queues (`learn-mcp-step-12-dev-order-imports` and `-dlq`) | A queue has **one** consumer, so sharing a queue would let one Worker take the other's messages |
| Consumer set to **1 message per call, 1 call at a time** (step 12 keeps 10 and 5) | So the backlog drops one by one and each message is its own log line |
| The same D1 | Same logins and company IDs, so the company seeded in step-12-dev matches |

The Durable Objects belong to each Worker, so the dev Worker had its own fresh `UserState` objects. That's why my `write_calls` row there was **id 1**.

**Undoing it.** When testing was done, I put `cloudflare.config.ts`, `package.json` (the `dev:deploy` script) and `src/index.ts` (which had read the queue names from config) back to exactly what step 12 was before. The committed step has **one** Worker with fixed queue names. The dev resources still exist on Cloudflare and Neon on purpose, for later testing. Nothing in the code points at them.

**Shaharyar (`shaharyar@example.com`).** To prove that run-time authority works, *the person who started* the import must lose their rights while it is running, and I didn't want to demote my own main account. So I created a second user:

1. As admin, I invited him with `invite_member` (the server sends no email; it returns a link).
2. In a private browser window, I created his account on the dev Worker's `/sign-in` page ("New here? Create an account"). The invitation page itself only signs in.
3. His email was marked verified in D1 (`emailVerified = 1`). Invitations only accept a verified email, and this server sends no verification email (see `TENANCY.md`, "Known limit").
4. He accepted and joined my company. As a **member**, his first `bulk_import_orders` was refused (see Gotchas). As an **admin**, he started the 601-line import. Then he was **demoted to member** mid-run, and the import stopped (screenshots above).

His account lives in the shared D1, so it is also visible to the graded step 12 Worker. That's harmless.

## Design decisions and tradeoffs

- **Keep the import's record in Neon, not in an "inline" store.** I could have kept the job's progress somewhere closer to hand: the Worker's memory, the queue message itself, KV, D1, or the user's Durable Object. Neon wins for four reasons:
  1. **One transaction.** The orders, the `import_rows` lines and the progress counts are written in the *same* Neon transaction. So "the order is saved" and "the line is recorded" happen together or not at all, which is what makes a redelivered message safe. With the record in another store (a Durable Object, D1 or KV), a crash between the two writes would save an order whose line isn't recorded, and the retry would save it again.
  2. **It lives beside the orders, under the same rules.** Row-level security, the company's own dedicated database for an enterprise tenant, and the same backups. A dedicated company's import history never leaves its database.
  3. **The others don't fit.** Worker memory is gone after the request (and the consumer may run on another machine). A message can't be updated once sent, and isn't queryable. KV can be a minute stale and can't count safely. D1 is for sign-in data only. A Durable Object is per user, and a progress count shared by up to 5 consumer calls at once would make every call queue up at that one object.
  4. **It's the business record.** "Who loaded what, when, and which lines failed" is part of the company's data, kept after the queue has forgotten the messages.
- **Queue the work, answer at once.** The chat never waits for 600 orders. The tradeoff: the user has to ask for the result (`get_import_status`), and the tool description tells the model not to send the file again.
- **Record the import in Neon *before* sending.** A message can never arrive for an import the consumer can't find. If sending fails halfway, the import is marked `failed` and any message that got through is skipped.
- **Check the file's shape in the tool, and each row in the consumer.** A bad header or an oversized file is refused at once, with nothing recorded. A bad row is just one failed line with a reason. One typo shouldn't cost the other 599 lines.
- **Whole orders per message, and one bad line fails its whole order.** An order is never split across two messages or half saved. The tradeoff: a 3-line order with one typo saves none of its lines (IMP-013 in the ChatGPT test).
- **One Neon transaction per message, with a savepoint per order.** The message's orders and its `import_rows` are saved together or not at all, so a retry never finds "an order saved but its line not recorded".
- **Idempotent by line number.** Queues delivers *at least once*, so the same message can arrive twice. `import_rows` has the key `(org_id, import_id, row)`, and lines already recorded are skipped.
- **Retry only what might work later.** An unreachable database or a dropped connection is retried with back-off. Bad data, a malformed message, someone else's import, or a demoted person is acked straight away, because retrying would fail the same way.
- **Re-check the role before every message.** The role from when the import was queued is never trusted. The cost: one D1 read per message.
- **Messages inside one batch run one after another.** Each message takes the company's order-numbering lock while it saves (order numbers are per company), so running them side by side would only make them queue for that lock. The parallelism is *between* consumer calls (up to 5 on step 12), and those calls overlap in fetching, parsing and checking.
- **The DLQ has a consumer.** Without one, a dead message would sit there for 4 days and then vanish, and its import would never finish.
- **The rate limit counts one import as one call.** The limit protects against a runaway model firing write tools, not against rows. The queue paces the rows.

## Gotchas I now understand

- **Producer and consumer are the same Worker, at different times.** The producer is `bulk_import_orders`, inside a normal `POST /mcp` request (a `fetch` event in the logs, logging `import_queued`). The consumer is the Worker's `queue()` handler, which Cloudflare calls in the background (a `queue` event, logging `import message …`). The producer ran once, at 22:57. The consumer ran two hours later, when the queue was resumed.
- **Message, batch and row are three different things.**
  - A **row** is one CSV line.
  - A **message** holds up to 50 rows, always whole orders. Repeated `order_ref` values are lines of the same order, kept in the same message.
  - A **batch** is what Cloudflare hands to one consumer call: up to 10 messages on step 12 (so up to about 500 rows), or 1 on dev.
  - The producer sends **all** messages in one go. The batch size only decides how the consumer takes them.
  - `import_rows` fills up message by message, not at the end.
- **Batches aren't stored anywhere.** A batch exists only for the length of one consumer call. What you can see is the messages: in the queue (List messages, the backlog), then in `import_rows` and the logs once processed.
- **Several companies can import at the same time.** All their messages share one queue, but each carries its own company and import ID. Each is saved into its own company's database (shared or dedicated) under row-level security. Two companies don't block each other; only one company's own messages take turns at its order lock. Up to 5 calls × 10 messages could be in flight at once (about 2,500 rows), and that is safe: every write is in a transaction, the order lock makes one company's messages take turns instead of deadlocking, and `maxConcurrency 5` keeps Neon connections in check.
- **Order is not guaranteed.** Part 3 can be processed before part 2. That's fine, because every message is independent and records its own lines.
- **"Acknowledge" (ack) means "done, delete it".** Our code acks every message it has dealt with (saved, refused or dropped). Clicking **Acknowledge** in the dashboard deletes a message *without processing it*: its lines would never be recorded, and the import would stay `running` forever.
- **Pausing stops delivery, not sending.** While paused, new imports still pile up in the queue. A message left in any queue past its retention period (**4 days** by default) is deleted.
- **A bad row never retries and never goes to the DLQ.** Even a message where every row is bad is simply recorded line by line and acked. Our code has no "too many bad rows" rule.
- **The road to the DLQ.**
  - A message goes there only after **4 failed attempts** (the first try plus `maxRetries 3`) from errors that aren't the data's fault, about 3.5 minutes with delays of 30, 60 and 120 seconds.
  - After 1 or 2 failed retries it is **still in the import queue**: counted in the backlog, hidden until its delay ends, and nothing from it saved. If a later try works, it never sees the DLQ.
  - In the DLQ, its consumer marks its lines as failed and acks it within seconds.
  - If even the DLQ consumer fails 3 times, the message is gone for good, because a DLQ has no DLQ of its own.
- **If messages are lost, the import never finishes.** The import stays `running`, and done + failed stays below the total. Lines saved from other messages stay saved; there is no rollback across messages. There's no timeout job in step 12. The fix is to import the missing lines again, not the whole file (see Observations).
- **HTTP 200 can carry a "403 Forbidden".** When Shaharyar was a member, ChatGPT showed "403 Forbidden: only company admins can import orders" while the log said **200**. The HTTP request worked: the tool ran and returned a *tool result* marked `isError: true`. MCP tool errors are results the model can read and explain, not HTTP codes. A real HTTP 401 or 403 only happens before any tool runs (a bad token, or someone who isn't in the company at all). That refused call still counted one write in his Durable Object, and nothing was written to Neon or the queue.
- **The dashboard's "3.5" backlog is an average.** The backlog is always a whole number of messages. The chart averages the readings in each time bucket, so a bucket across the drop from 4 to 3 shows 3.5.
- **A log record's "event-size 5287" is its size in bytes,** and "cf-worker-event" is just the record type. Neither says whether the tool succeeded.
- **Finding the producer in the logs.** Filter `event = "import_queued"`, or search the `import_id`, and make the time range wide enough. A `$workers.eventType = "queue"` filter hides it, because the producer is a `fetch` event.

## What happens when something goes wrong

| If… | Tool | Neon | Queue | Durable Object |
| --- | --- | --- | --- | --- |
| The user isn't an admin | `403 Forbidden` tool error (HTTP 200) | Nothing | Nothing | One write counted |
| More than 20 write calls in a minute | "Rate limit reached… wait N seconds" | Nothing | Nothing | Refused calls aren't recorded |
| The DO can't be reached | Refused ("the rate-limit check couldn't run"): fails closed | Nothing | Nothing | — |
| Bad header, too many rows, an unclosed quote, an order over 50 lines | "Nothing was imported…" | Nothing | Nothing | One write counted |
| Neon is down when the tool runs | Database error, nothing queued | No import row | Nothing | One write counted |
| The queue send fails | "The import couldn't be queued…" | Import marked `failed` | Any message already sent is skipped later | — |
| A row is bad (date, quantity, unknown customer or product) | Status shows the line and the reason | Line recorded `failed`, the rest saved | Message acked | — |
| Neon is unreachable while consuming | — | Transaction rolled back, nothing saved | `retry` after 30, 60, 120 s; after 4 attempts it moves to the DLQ, whose consumer marks the lines failed | — |
| The same message arrives twice | — | Lines already recorded are skipped, no duplicate orders | Acked | — |
| The importer is **demoted** or **removed** mid-run | Status: `refused`, with the reason | Earlier lines stay saved, the rest are never saved | First message after the change: "refused". Every later message: "dropped… already refused". All acked, no retries, no DLQ | — |
| A message names another company's import | — | Not found under row-level security, nothing written | Dropped and acked | — |
| A message is malformed | — | Nothing | Dropped and acked | — |
| A message is lost (dashboard Acknowledge, 4-day expiry, or the DLQ consumer failing) | Status stays "running" | Partly saved, never `finished` | — | — |
| The same CSV is imported twice | Two separate imports | **Duplicate orders**: `order_ref` only groups lines inside one file, and isn't stored on the order | — | — |

## Observations and abnormalities

1. **Mid-run demotion worked exactly as designed** (import `16d4049e…`). Parts 1 to 4 were saved (191 done, 5 failed). Shaharyar was demoted. On resume, part 5 was **refused** (15:37:14 UTC) and parts 6 to 13 were **dropped** one per second ("import is already refused"). The backlog went to 0 with no retries and nothing in the DLQ. 405 lines were never processed.
2. **Re-importing after a refusal makes duplicates.** After that test, I imported the same 601-line file again as myself (import `b9d16204…`, all 13 parts saved, 583 done and 18 failed). The 191 lines saved by Shaharyar's refused import now exist twice in step-12-dev. The right recovery is to import only the lines that weren't processed. A real fix would store `order_ref` on the order with a unique key per company (see Additions or Suggestions).
3. **The consumer is waiting on the database, not computing.** Each one-message call took 15 to 18 seconds of wall time but under 0.2 seconds of CPU. That is Neon round-trips through Hyperdrive (one savepoint and one `createOrder` per order), not Worker work.
4. **Messages hold 45 to 49 rows, not exactly 50,** because whole orders are kept together: 196 lines became 4 messages, and 601 lines became 13.
5. **The import's Durable Object footprint is tiny,** compared with step 11 (below): one `write_calls` row per import, whatever its size.
6. **Both clients first failed to connect to the new dev Worker** ("couldn't finish connecting" in Claude, "We could not confirm the connection" in ChatGPT). After its setup was completed, both connected.
7. **The graded step 12 Neon branch had to be recreated.** Its old endpoint (`ep-old-fog…`) refused the connector's password and couldn't be found in my Neon account. I made a new branch and pointed the *same* Hyperdrive configs at it, so their IDs, and `cloudflare.config.ts`, didn't change.
8. **Paused-queue lag shows clearly.** The 4 messages waited about 1,010 seconds (the "consumer lag" chart) and then emptied in about 45 seconds once resumed.

## Step 11 compared with step 12

| | Step 11 (Durable Objects) | Step 12 (Queues) |
| --- | --- | --- |
| The problem | Remember a half-built order *between* messages | Do a big job *after* the message, in the background |
| The main new piece | `UserState`, one per company and user | A queue plus a consumer in the same Worker |
| How the DO is used | The **star**: the draft (`draft`, `draft_lines`), the 24-hour alarm, and the rate limit | Only the **rate limit**: one `write_calls` row per import. The consumer never touches the DO |
| When Neon is written | Once, when the draft is confirmed | Message by message, in the background |
| Who decides it's safe | The user, by confirming a preview with `draft_version` | The consumer, by re-checking the role in D1 before every message |
| Consistency tool | The DO runs one request at a time | One transaction per message, a lock per import and per company, and idempotent line keys |
| What a failure looks like | The draft is kept for a retry | The message is retried, then goes to the DLQ, or the line is recorded as failed |

Both steps share the rule from step 7: **the company and user come only from the verified token**, never from tool input. In step 11 that names the Durable Object. In step 12 it fills the tenant envelope that travels inside every queue message.

## Tenant isolation

- Every message carries the **tenant envelope** (`orgId`, `userId`, `requestId`), built by the tool from the verified token. Nothing in a CSV row can name a company.
- The consumer opens its transaction for the envelope's company, so row-level security on `imports`, `import_rows`, `orders` and `order_lines` applies. Another company's import ID is "not found", and the message is dropped with nothing written (tested in `test/imports/consumer.test.ts`).
- The consumer re-checks **membership and role** in D1 before every message (removal and demotion are both tested, and demotion was shown live above).
- `get_import_status` only shows the caller's *own* imports, even within the same company (`chatgpt-import-not-found.png`, and a test).
- The same code saved into a **shared** database (Claude, `3d81c408…`) and a **dedicated** one (ChatGPT, `ea1d5f90…`). The tenant router picked the database, and the tools never knew which.

## Tests

`npm run typecheck` passes, and **514 of 514 tests pass in 42 files** (run on 22 Dec 2026, about 15 minutes). The new ones:

| File | What it proves |
| --- | --- |
| `test/imports/csv.test.ts` | Line numbers, quotes, BOM and CRLF, the limits, 50-row messages, **never splitting an order**, rows with no `order_ref` |
| `test/imports/consumer.test.ts` | Groups lines by `order_ref`; one bad line fails its whole order; back-off 30 s up to 5 minutes; **no duplicate on redelivery**; refused when the importer is **demoted** or **removed**; another company's import dropped with nothing written; malformed messages dropped; **retry and nothing saved when the database is down**; dead messages marked failed and the import finished |
| `test/imports/bulk-import-orders.test.ts` | Annotations; records a queued import for the caller's company; each call is a new import; a bad header records nothing; no company in the arguments; refused for a member |
| `test/imports/get-import-status.test.ts` | Queued, finished and refused states; paging and common reasons; **a colleague's import isn't shown**; an unknown ID gets the same answer |
| `test/tenancy/cross-tenant.test.ts` | Import attacks added to the cross-tenant suite |

## Additions or Suggestions

These are ideas, not built in this step.

### Idempotency of `bulk_import_orders`

There are two kinds of idempotency here, and the step has only one of them:

- **The consumer is idempotent.** A message delivered twice saves nothing twice, because of the `import_rows` key `(org_id, import_id, row)` (tested: "never saves an order twice when the same message is delivered again").
- **The tool is not idempotent, on purpose.** Its annotation says `idempotentHint: false`, and every call makes a new `import_id`. So a model that retries after a timeout, or a user who sends the file again, creates a **second import and duplicate orders**. The tool description asks the model not to do this, and `get_import_status` repeats it. That is a request, not a guarantee. Observation 2 shows it happening.

Two ways to make the tool itself safe to repeat:

1. **A content fingerprint.** Store a SHA-256 of the CSV text in `imports`, with a unique index on `(org_id, started_by, csv_sha256)` for imports that aren't `failed` or `refused`. When the same person sends the same file again, return the existing `import_id` and its status instead of queuing it again, unless they pass `force: true`. Nothing new comes from the model, so there's no way to aim it at another company.
2. **Order references kept on orders.** Store `order_ref` on each order, with a unique key on `(org_id, order_ref)`. Re-importing a file, or part of one, then skips orders that already exist, which also makes "import only the missing lines" safe after a refusal or a lost message.

### For the dead-letter queue

1. **An alarm, not just a log line.** A message reaching the DLQ means the database was unreachable for minutes. Today that only shows up as a `dead import message …` log line. Send it to an alert (a Workers Logs alert, or an email to the operator), with the import ID and the error, so someone knows without reading the logs.
2. **A way to replay.** Keep the dead message's rows, for example in an `import_dead_parts` table, instead of only marking the lines failed. Then an admin tool `retry_failed_import_part`, or simply resuming, can try them again once the database is back, instead of the user re-uploading those lines by hand.
3. **Tell the user why.** Store the last error class with the dead message ("database unreachable", not the raw error), so `get_import_status` can say "these 48 lines failed because the database was down; they're safe to import again" rather than one generic reason.
4. **Watch the DLQ's backlog.** It should almost always be 0. Anything above 0 for more than a few minutes means its own consumer is failing too, and those messages are 3 tries from being deleted.

### Other improvements

1. **Notice stuck imports.** A scheduled check that marks an import `failed` if it has been `running` for, say, a day, with "some lines were never processed; import them again". Step 13's Workflows suit this kind of job better.
2. **A "re-import the missing lines" helper.** `get_import_status` could list the lines with no `import_rows` entry, so the user re-imports only those.
3. **A failure threshold.** Optionally refuse the rest of an import if more than, say, half of its lines fail, so a wrong file doesn't half-load.
4. **A clearer member experience.** Describe `bulk_import_orders` as admin-only in the tool list for members, so the model doesn't try it.

## Submission checklist status

- [ ] Fork synced with the bootcamp repo
- [x] All code for this step is in `step-12-queues/`. Commit and push it in GitHub Desktop.
- [x] No secrets committed: `.dev.vars*` and `.env` are git-ignored.
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works
- [x] Tenant isolation: every message carries the tenant envelope, the consumer re-checks it before writing, and another company's import is dropped
- [x] Authority at run time: tests for removal and demotion mid-import, and a live demotion (`chatgpt-member-access-revoked-midrun.png`)
- [x] Works in Claude (`claude-passed-import-queue.png`, `claude-import-status.png`)
- [x] Works in ChatGPT (`chatgpt.png`, `chatgpt-import-queued.png`, `chatgpt-import-status*.png`)
- [ ] Screenshots: there is **no `claude.png` yet**. Add one (or rename `claude-import-status.png`), showing an import started and its status with failed rows
- [x] NOTES.md starts with the live `/mcp` URL
- [ ] Reflection, below
- [ ] Tag `step-12-done` and push it (GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submit, or update my response in, the form

## Reflection

- _What I learned_:
- _What was hard, and how I got past it_:
- _What I will learn next on my own_:
