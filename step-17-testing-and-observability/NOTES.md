# Step 17 notes: Testing and observability

Live server: https://learn-mcp-step-17.usamahussain3.workers.dev/mcp

**Find your way:** [the story](#the-story-of-this-step) · [every .md file](#every-md-file-and-when-to-open-it) · [what I added](#what-i-added) · [accounts and databases](#which-account-and-which-database-each-app-uses) · [one request](#following-one-request-the-happy-path) · [when it breaks](#the-same-request-when-something-breaks) · [tests](#what-the-tests-cover) · [logs and dashboard](#logs-traces-and-events-and-how-to-find-them-in-cloudflare) · [screenshots](#the-screenshots-the-evidence) · [gotchas](#gotchas)

## What I built and how to run it

This step adds almost no new features. It adds ways to find out whether the server works, and where to look when it doesn't.

| Added | What it tells me |
| --- | --- |
| 948 tests in the Workers runtime, on a throwaway Postgres | When a tool is called, does it do the right thing, and only for its own company? |
| [Evals](evals/): 30 prompts from a manager and staff | Does the model choose the right tool from our descriptions? |
| [Manual pass](evals/manual-pass.md) in claude.ai, Claude Desktop and ChatGPT | Does it work in the real apps? |
| [Oracle](verification/oracle.md): 16 cases worked out in a spreadsheet, without the server's code | Are the business answers right? |
| Logs, traces and [OBSERVABILITY.md](OBSERVABILITY.md) | What happened, and where do I look? |
| [ARCHITECTURE.md](ARCHITECTURE.md) and its check | Did a change cross a boundary? |
| [CI](../.github/workflows/step-17-ci.yml) on every push | Is all of this still true for the newest commit? |

[VERIFICATION.md](VERIFICATION.md) has the results of all four levels, and what they don't prove.

**How to run it**

Setting it up from zero works as in [step 16's notes](../step-16-security-hardening/NOTES.md#set-it-up-deploy-it-and-test-it-yourself), with `17` in place of `16` in the names. Then, inside this folder:

| Command | What it does | It needs |
| --- | --- | --- |
| `npm run typecheck` | Checks the types | nothing |
| `bash scripts/check-architecture.sh` | Checks the five architecture rules | nothing |
| `npm test` | Runs all the tests | a test database, on Neon or on your computer: see `.dev.vars.example` |
| `npm run evals:login`, then `npm run evals` | Runs the evals against the live server | `ANTHROPIC_API_KEY` in `.dev.vars`. Each run costs a little |
| `npm run verify:login -- --as A`, the same with `B`, then `npm run verify:oracle` | Compares the live answers with my oracle | signing in as a test user of each company |
| `npm run deploy` | Builds the widgets and deploys | a Cloudflare sign-in |

## My decisions

### Tool changes after the evals (27 December 2026)

I ran 30 prompts against all 27 tools, then decided each proposed change. The full table is in [evals/tool-review.md](evals/tool-review.md).

| Change | Why |
| --- | --- |
| The setting `sales_threshold` is now called **`large_order_from`** | The old name was easy to mix up with the monthly target. See the note below |
| `get_company_settings` also returns **`monthly_sales_target`** | "Have we hit our target?" needs the goal and the month's sales, and no tool returned the goal. It is one goal for every month. It is still changed with `update_company_playbook` |
| `add_to_draft`'s description says its answer shows the whole draft | The model called `view_draft` first each time, which wasn't needed |
| I kept every tool, and all ten questions of `answer_business_question` | Each belongs to an earlier step, and someone may want to test it here |

> **If you look for `sales_threshold`:** steps 7 to 16 use that name in `get_company_settings` and `update_company_settings`. From step 17 it is `large_order_from`, and the old name is refused. Only the name changed, not the meaning: the order total from which ONE order counts as large.
>
> Two things keep the old word on purpose:
> - The database column is still `company_settings.sales_threshold`, so no migration is needed and saved values stay. Only `src/settings/settings.ts` knows the old name.
> - The event is still `sales.threshold_reached`, because apps subscribe to it by name. It is about the MONTH's goal, `monthly_sales_target`, not about large orders.

### The wording for orders given one by one (30 December 2026)

In all three apps, a list of items read out on the phone stayed in the chat and was never saved, although the evals had passed. I changed the first sentence of `add_to_draft`'s description and added two sentences to the server's instructions. After that, four of five tries saved the draft. The details are in [evals/manual-pass.md](evals/manual-pass.md).

### Logs and traces (27 December 2026)

Where to look when something breaks is in [OBSERVABILITY.md](OBSERVABILITY.md).

| Choice | Why |
| --- | --- |
| Each tool call writes one `tool_call` line, beside the audit record from step 16 | The audit record is kept for good and says who did what. The new line is for finding faults, so it adds the kind of error |
| The kind of error is one of 13 fixed words | They can be counted and filtered, and a fixed word can't hold personal data |
| Only `failed` is written at error level | A refused order is the server doing its job. An alert should mean that our server broke |
| Spans never hold an error's message | A Postgres message can repeat a row's values. The span has the code, and the log has the message with secrets and emails removed |
| Logs drop everything after the `?` in an address | The sign-in pages carry sign-in values there, and Cloudflare didn't hide all of them |
| Every request is logged and traced | There is little traffic, so any one call can be found |

### Architecture rules (27 December 2026)

The five rules and the reason for each are in [ARCHITECTURE.md](ARCHITECTURE.md). `bash scripts/check-architecture.sh` checks them.

To make the code keep the rules, these things changed first:

| Change | Why |
| --- | --- |
| The search setting moved from `search.ts` to `tenant.ts`, and the seed code uses `tenant.ts` | Only one file may call `set_config` |
| `tier.ts` asks `router.ts` for the database address | One file reads the addresses |
| The search tools and the rate limits no longer receive the whole `env` | It also holds every secret |
| `errors.ts` and `untrusted.ts` moved from `src/tools/` to `src/answers/` | Only `server.ts` may import from `src/tools/` |

**The deliberate failure.** I had `import { Client } from "pg";` added to `src/tools/list-orders.ts`, ran the check, and had it taken out again. It was never committed. The check printed:

```text
FAIL 4a. Only src/db/client.ts imports the database driver
     src/tools/list-orders.ts:1: import { Client } from "pg";

1 break(s) of ARCHITECTURE.md. Fix the code, or ask the owner to change the rule. Never do both in one commit.
```

### CI (27 December 2026)

[The workflow](../.github/workflows/step-17-ci.yml) runs on every push, as two jobs: the architecture check, and the type check with the whole test suite.

| Choice | Why |
| --- | --- |
| The tests use a Postgres that starts inside the GitHub job, not Neon | No secrets in a public fork, and no Neon storage used. It has the live versions: Postgres 18 and pgvector 0.8.7 |
| The tests' database owner is not a superuser | It has the same rights as Neon's owner, so a missing right still shows |
| The architecture check is its own job | It answers in seconds, whatever the tests do |

**The first run found a real bug.** 942 of 943 tests passed. "Shows the newest import" failed, though it had always passed on my computer.

- **Cause:** the query returned `created_at` as text, cut to whole seconds, and then sorted by that text instead of the real time. Two imports from the same second tied, and the older one could win. On my computer each step takes longer than a second, because Neon is far away, so the tie never happened. In CI the database is next to the tests.
- **Fix:** `ORDER BY imports.created_at`. The report status query had the same mistake and is fixed too.
- **Proof:** `test/newest-first.test.ts` puts five rows in one second. Both tests fail on the old queries and pass on the new ones.

### What the live logs and traces showed (27 December 2026)

I asked Claude (shared database) and ChatGPT (dedicated database) the same three questions.

| Tool | Claude | ChatGPT |
| --- | --- | --- |
| `list_orders` | 81 ms | 1,682 ms |
| `get_sales_summary` | 30 to 83 ms | 1,126 ms |
| `search_sales_policy` | 357 to 558 ms | 1,678 ms |

**Why ChatGPT was slower:** in the traces, its calls ran in Auckland and Claude's ran in Virginia, where Neon is. One database transaction took about 900 ms from Auckland and about 50 ms from Virginia. So the likely cause is distance, not the dedicated database.

**One report, followed by its `requestId`** from the tool call into the Workflow:

| Time (UTC) | What happened |
| --- | --- |
| 16:06:56 | `start_sales_report` is `denied`, `missing_scope`: Claude had not been allowed to write yet |
| 16:08:19 | After I allowed it, the call is `ok` in 1,288 ms. `workflow.start` took 991 ms of that |
| 16:08:22 to 16:08:25 | Five `workflow.step` spans: check access 485 ms, measure report 487 ms, read orders 505 ms, compute totals 0 ms, save report 615 ms |
| 16:08:25 to 16:09:43 | Waiting for approval |
| 16:08:58 | `approve_report` is `denied`, `missing_scope`: approving needs its own permission |
| 16:09:29 | `approve_report` is `asked`: it wants my confirmation |
| 16:09:43 | `approve_report` is `ok`, and `publish report` takes 697 ms |

None of these is an error. The log shows the server refusing and asking, as it should.

## The story of this step

After step 16, Stockroom's assistant could do a lot: 27 tools, two databases, imports, reports, events, and a guard at every door. Everything seemed to work. But "it seems to work" is not something I can tell a client.

> 🏬 **Stockroom's ask:** how do we know that it works, and how will we find out when it stops working?

So this step is about proof. Think of a new car. Building it was steps 1 to 16. Now I test each part on a bench, drive it on a real road, compare the speedometer with a stopwatch, and put lights on the dashboard.

| In the car | In this step | The question it answers |
| --- | --- | --- |
| Test each part on a bench | Unit tests | Does this small piece do its job? |
| Test the parts together | Integration tests | Do the server, databases, queues and Workflow work together? |
| Does the driver find the right pedal? | Evals | Does the AI choose the right tool? |
| A drive on a real road | Manual pass and browser check | Does it work in Claude and ChatGPT? |
| A stopwatch beside the speedometer | The oracle | Are the numbers true? |
| Lights on the dashboard | Logs, traces and metrics | What is happening right now? |
| Rules for the garage | Architecture check | Did somebody connect the wrong wires? |

**What I didn't expect:** every one of these found something that the others had missed. That is the main lesson of this step, and the table below shows it.

| What was wrong | Who found it | Why the others missed it |
| --- | --- | --- |
| "Have we hit our target?" had no good answer, because no tool returned the target | Evals | Every tool worked. The answer just wasn't in any of them |
| The newest import could be the wrong one | CI | On my computer the database is far away, so two rows never fell in the same second |
| The chart showed 169K instead of 168,960 | Browser check | The server's number was right. Only the label was short |
| The apps kept showing the old chart after a deploy | Looking at the real apps | The tests read the new file. The apps had most likely kept the old one |
| An order given item by item was never saved | Manual pass | The tests call the tool themselves, and the evals always show the model every tool |

## Every .md file, and when to open it

There are many files, but each one has a single job. **If you only read three, read this one, `VERIFICATION.md` and `OBSERVABILITY.md`.**

| File | Open it when you want to know | Written in |
| --- | --- | --- |
| `NOTES.md` | The whole story. Start here | Step 17 |
| [README.md](README.md) | What the bootcamp asks for in this step | The bootcamp's own file |
| [VERIFICATION.md](VERIFICATION.md) | Does it work, and what is the proof? One page | Step 17 |
| [OBSERVABILITY.md](OBSERVABILITY.md) | Something broke. Where do I look? | Step 17 |
| [ARCHITECTURE.md](ARCHITECTURE.md) | How the parts connect, and the five rules they must keep | Step 17 |
| [SECURITY.md](SECURITY.md) | What could an attacker try, and what stops them? | Step 16 |
| [TENANCY.md](TENANCY.md) | How are the companies kept apart? | Step 7, and updated since |
| [evals/tool-review.md](evals/tool-review.md) | Which tool changes were proposed, and which I refused | Step 17 |
| [evals/manual-pass.md](evals/manual-pass.md) | Every prompt, with the result in each app | Step 17 |
| [evals/results/choice.md](evals/results/choice.md) | Which tools the model chose **before** my changes | Made by a script |
| [evals/results/choice-after-changes.md](evals/results/choice-after-changes.md) | The same **after** the changes of 27 December | Made by a script |
| [evals/results/connector.md](evals/results/connector.md) | The 9 prompts that ran for real, read-only | Made by a script |
| [verification/oracle.md](verification/oracle.md) | The 16 business questions, my answers and how I got them | Step 17 |
| [verification/comparison.md](verification/comparison.md) | My answers beside the server's | Made by a script |
| [verification/browser/results.md](verification/browser/results.md) | What the widgets really showed on the screen | Step 17 |
| [policies/](policies/README.md) | The made-up sales policies that the search reads | Step 8 |
| [src/skills/](src/skills/README.md) | How the shared skill works. `monthly-sales-review/SKILL.md` is the skill itself, and the server reads it | Step 10 |

## What I added

### Technologies new in this step

| Technology | What it is | Why it's here |
| --- | --- | --- |
| Workers Logs | Cloudflare keeps every log line for 7 days, and I can search them | To find one call among hundreds |
| Workers traces and custom spans | A timeline of one request, with a bar for each piece of work | To see where the time went |
| GitHub Actions | A computer at GitHub that runs my checks on every push | It can't forget, and it isn't my computer |
| The Claude API (`@anthropic-ai/sdk`) | Lets a script ask the model directly. It is used only by the evals, never by the server | To ask 30 prompts, 3 times each, without typing |
| The API's MCP connector | Lets the API call my live server's tools by itself | To run the read-only prompts for real |
| A browser inside the Claude app | Claude can read the page and take screenshots | To check what a user sees |

### Tools

**This step adds no new tool.** There are still 27. These are the ones I changed:

| Tool | What changed | Why |
| --- | --- | --- |
| `get_company_settings` | Also returns `monthly_sales_target`. `sales_threshold` is now `large_order_from` | The target question needs it, and the old name was easy to mix up |
| `update_company_settings` | Takes `large_order_from` | The same new name |
| `add_to_draft` | Its description says when to call it, and that the answer shows the whole draft | Items were kept in the chat, or the model made extra calls first |
| `get_import_status`, `get_report_status` | Sort by the real time | The wrong one could be "the newest" |
| Every tool | Says what kind of error it had, for the log | "It failed" doesn't help me. "The queue failed" does |

### New files in the code

| File | Important pieces | What they do |
| --- | --- | --- |
| `src/spans.ts` | `inSpan` | Puts a timer with a name around a piece of work |
| | `errorWord` | Turns an error into one safe word, such as `23505`. Never its message |
| | `whose` | Marks a span with the company and the request |
| `src/db/traced.ts` | `tracedTransaction` | Every database transaction goes through it. It times the connection and my queries separately |
| `src/retrieval/worker-embedder.ts` | `workerEmbedder` | The only file that touches the AI binding, so the search code never receives the secrets |
| `src/answers/errors.ts` | `ErrorType`, `toolError`, `databaseError` | The 13 fixed words for what went wrong. Moved here from `src/tools/` |
| `src/answers/untrusted.ts` | `dataResult` | Marks stored text as data. Only moved |
| `scripts/check-architecture.sh` | Rules 1 to 5 | Searches the code for a broken rule, and names the file and the line |
| `scripts/evals.ts` | `askChoice`, `askForReal`, `grade` | Asks the model, then compares its choice with the expected one |
| `scripts/evals-server.ts` | `call`, `readDefinitions` | Talks to the live server over MCP |
| `scripts/evals-login.ts` | `main` | I sign in with my browser, and the script gets a **read-only** token for an hour |
| `scripts/verify-oracle.ts` | `readOracle`, `callTool` | Compares the server's answers with mine. It knows the questions, but not the answers |
| `evals/prompts.json` | 30 prompts | 16 from a manager and 14 from staff, each with the tool I expect |
| `.github/workflows/step-17-ci.yml` | Two jobs | The architecture check, and the type check with all the tests |

### Files I changed

| File | What changed | Why |
| --- | --- | --- |
| `cloudflare.config.ts` | Logs and traces on for every request. `redactQueryString` hides everything after the `?` in an address | Sign-in pages carry private values there |
| `src/audit/calls.ts` | `logToolCall` writes the `tool_call` line, and `auditExtension` puts a `tool.call` span around each tool | One place that every tool call passes, so no tool can forget it |
| `src/tools/scopes.ts` | A call without permission also writes a `tool_call` line | Such a call never reaches the tool, but I want to see it |
| `src/db/for-tenant.ts`, `src/tenant/tier.ts` | Use `tracedTransaction` | No transaction without a timer |
| `src/db/tenant.ts` | `scanUntilEnough` moved here from the search code | Rule 1: only this file may change database settings |
| `src/state/rate-limit.ts` | Reads its three settings by name | It used to receive everything, secrets included |
| `src/imports/consumer.ts`, `src/events/publish.ts` | `queue.message` spans, with the try and the outcome | Background work can be followed too |
| `src/tools/bulk-import-orders.ts`, `src/events/messages.ts` | `queue.send` spans | The same, on the sending side |
| `src/reports/workflow.ts` | `traced` puts a span around each step | To see which step of a report was slow |
| `src/reports/start.ts`, `status.ts`, `task-store.ts`, `src/tools/approve-report.ts` | Spans for each message to the Workflow | The same |
| `src/settings/settings.ts` | The new name `large_order_from`. The database column keeps its old name | No migration, and nobody's saved value is lost |
| `src/widgets/resources.ts`, `scripts/build-widgets.ts` | Each widget's address holds a version made from its contents. `versionedUri` builds it. Old addresses still open | The apps kept showing the old chart |
| `widgets/sales-chart/SalesChart.tsx`, `widgets/shared/format.ts` | The whole amount beside each bar | 169K is not 168,960 |
| `src/server.ts` | Two more sentences in the server's instructions | Orders given item by item were not saved |

## Which account and which database each app uses

| App | Signed in as | Company | Neon database | Hyperdrive binding |
| --- | --- | --- | --- | --- |
| Claude, on the web and Desktop | Usama Hussain, admin | Usama Hussain's company ("Company A") | The **shared** one, `neondb` | `HYPERDRIVE` |
| ChatGPT | Shaharyar Sajid, admin | Shaharyar Sajid's company ("Company B") | Its **own**, `stockroom_dedicated_1` | `HYPERDRIVE_DEDICATED_1` |

Both use the same server and the same Neon branch, `step-17`. Both start with the same 124 sample orders. **Company B has one more, order 1125**, and I added it on purpose. With two identical companies, a leak between them would be invisible: the wrong company's numbers would look right.

You can see it in the screenshots. Asked for 2026, Claude shows 124 orders and Rs 5,334,580. ChatGPT shows 125 orders and Rs 5,340,040. The difference is Rs 5,460, which is exactly order 1125.

## Following one request: the happy path

This is the real order 1125, from the live logs and traces of 28 December. I told ChatGPT to order 7 Gel Pen Box of 12 for Jinnah Stationers. The times are in UTC. Add 5 hours for Pakistan.

**First call: "are you sure?"**

| Time | What happens | Where |
| --- | --- | --- |
| 15:38:54.8 | The request arrives, and the token is good. One request is counted | Durable Object (`takeSlot`) |
| 15:38:55.1 | Is this person still a member of the company? | D1 |
| 15:38:55.3 | Where does this company's data live? In its own database | Neon, shared database |
| 15:38:56.2 | `create_order` starts. One change is counted | Durable Object |
| 15:38:56.5 | It reads the company's settings, finds the customer, the product and the price, and then **rolls back** | KV, then Neon, dedicated database |
| 15:38:59.5 | It answers with a summary and a question. The result is `asked`, after 3.3 seconds. **Nothing is saved** | One log line, one audit record |

**I say yes. About 9 seconds later, the second call:**

| Time | What happens | Where |
| --- | --- | --- |
| 15:39:08.2 | The same three checks again: limit, member, database | Durable Object, D1, Neon |
| 15:39:09.6 | `create_order` starts again, and looks the price up again | KV, Neon |
| 15:39:12.8 | My yes is marked as used, so it can't work twice | Durable Object (`useConfirmation`) |
| 15:39:13.1 | The order, its line and a note "an order was created" are saved **together** | Neon, dedicated database |
| 15:39:16.1 | The result is `ok`, after 6.5 seconds. One message goes to the events queue | Log, audit record, Queue |
| 15:39:18.5 | In the background, the queue consumer picks the message up | Queue |
| 15:39:18.9 to 15:39:20.6 | It reads the note, and looks for anyone who asked to hear about new orders | Neon, D1, Durable Object |
| 15:39:20.9 | `events published`. Done | Log |

```
  ChatGPT ──► Worker ──► Durable Object   may you call again? was this yes used before?
                │  ├───► D1               are you still a member?
                │  ├───► KV               which currency?
                │  └───► Neon             check, then save the order and its note together
                ▼
              Queue ──► consumer ──► Neon, D1, Durable Object   who wants to hear about it?
```

**Three things to notice**

1. **All the checks run twice.** Nine seconds is long enough for somebody to be removed from the company.
2. **The order and its note are saved in one transaction.** Either both exist or neither does. If the queue then loses the message, the note is still there, and the hourly job sends it.
3. **Almost all of the 6.5 seconds is waiting for Neon.** The Durable Object answers in about 0.15 seconds.

A longer story, a report that runs in the background, is under [One report, followed by its `requestId`](#what-the-live-logs-and-traces-showed-27-december-2026).

## The same request, when something breaks

| What breaks | What the user sees | What happens to the order | In the log | How I know |
| --- | --- | --- | --- | --- |
| The token is wrong or old | They must sign in again (401) | Nothing | No `tool_call` line | Tests |
| Too many requests in a minute | "Too many requests", with the seconds to wait (429) | Nothing | `rate_limited` | Tests |
| The person has left the company | "You are no longer a member" (403) | Nothing | An audit line, `denied` | Tests |
| The app has no permission to write | It is asked to get more access | Nothing. The tool never runs | `denied`, `missing_scope` | **Seen live**, with a report |
| The product's name is wrong | A clear sentence, and the AI can correct itself | Nothing | `refused`, `rule_broken` | **Seen live**, in ChatGPT |
| The person says no | "Not confirmed, so nothing was done" | Nothing | `refused` | Tests |
| The same yes is sent twice | The second one is refused | Saved once | `refused` | Tests |
| **The Durable Object** doesn't answer | "The rate-limit check couldn't run just now" | Nothing. If I can't count, I don't let it through | `failed`, `user_state` | In the code |
| **Neon** doesn't answer | "Your company's data can't be reached just now" before the tool starts (503), or "The sales database couldn't answer" inside it | Nothing. A transaction saves everything or nothing | `failed`, `database` | In the code |
| **D1** doesn't answer | "Your company's data can't be reached just now" (503) | Nothing. No tool starts | `tenant route lookup`, an error line | In the code |
| **KV** doesn't answer | Tools that need the settings can fail. Sales answers still come, with PKR as the label | Nothing is lost. KV holds only copies | An error line | In the code |
| **The queue** doesn't take the message | Nothing. The order is saved | Saved. The hourly job sends the event later | `event_publish_not_queued` | In the code |
| **The Workflow** can't start (a report, not an order) | "The report couldn't be started just now" | No report is made | `failed`, `workflow` | In the code |
| **Workers AI** doesn't answer (a search, not an order) | "The embeddings model couldn't read the question" | Nothing is changed | `failed`, `embeddings` | In the code |
| The tool itself has a bug | "Something went wrong, and it may not have finished. Check before trying again" | Unknown, and the answer says so honestly | `failed`, `unexpected` | In the code |

"In the code" means that I read what the code does, but I didn't break the live part to see it.

**The rule behind the table:** when a guard can't do its check, the answer is no.

## What the tests cover

There are 948 tests in 67 files. They run in the real Workers runtime, with a real Postgres that is thrown away afterwards.

| Kind | What it does here | Example |
| --- | --- | --- |
| **Unit test** | Checks one small function, without a network | "1 January 2101 is not a date that a search accepts" |
| **Integration test** | Signs in as a test user, calls the server over MCP, and looks in the database, the Durable Object or the queue afterwards | Two users of one company each start a draft. Neither can see the other's |
| **Cross-tenant test** | Attacks the tools as another company | Company B asks for Company A's import by its ID, and gets nothing |

New or extended in this step:

| Test file | What it proves |
| --- | --- |
| `two-users.test.ts` | Two people work at the same time, and nothing mixes: imports, reports, events and drafts |
| `worker-entry.test.ts` | Each queue message reaches the right handler, and an unknown queue isn't dropped silently |
| `observability.test.ts` | One log line for each call, spans that belong together, and never an error's message on a span |
| `pure-logic.test.ts` | The small pieces: progress numbers, names, dates, fingerprints |
| `newest-first.test.ts` | The bug from CI. Five rows in one second, and the right one wins |
| `widgets.test.ts` | A changed widget gets a new address, and an old address still opens |
| `currency.test.ts` | The whole amount beside a bar, not 169K |

**What tests can't tell me:** whether the AI will choose the tool. In a test, my code makes the call. In a chat, the model decides.

| | Tests | Evals | Manual pass | Oracle |
| --- | --- | --- | --- | --- |
| Is the code right? | ✅ | | | |
| Does the model pick the right tool? | | ✅ | ✅ | |
| Does it work in the real apps? | | | ✅ | partly, with 13 checks in the browser |
| Is the number true? | only if the test is right | | | ✅ |

## Logs, traces and events, and how to find them in Cloudflare

| To see | Click | What you find |
| --- | --- | --- |
| Is anything wrong? | **Workers & Pages**, `learn-mcp-step-17`, **Metrics** | Requests, errors and time |
| One call | **Observability**, **Overview**, and filter on `event = tool_call` | Who, which tool, how long, how it ended |
| Where the time went | **Observability**, **Traces**, and click one | A bar for each piece of work |
| Drafts and limits | **Durable Objects**, `UserState`, and one object's data | The tables below |
| A report | **Workflows**, `learn-mcp-step-17-sales-report` | Each step and each try |
| Messages that wait | **Queues** | Two queues, and a dead-letter queue for each |

**The live numbers.** From 27 to 31 December, the logs held 258 tool calls: 236 `ok`, 15 `asked`, 5 `refused`, 2 `denied` and **0 `failed`**. 188 came from Company A and 70 from Company B. The evals and the oracle comparison are in these numbers too.

### Inside the Durable Object

Each person has one object for each company. It is a small private notebook that only the server can open. Its tables:

| Table | What it holds |
| --- | --- |
| `draft`, `draft_lines` | The order being put together. It is thrown away after 24 hours |
| `rate_calls` | One row for each call that was let through |
| `used_confirmations` | Every yes that was already used |
| `event_subscriptions`, `event_deliveries` | Who wants to hear about events, and what was sent |
| `meta` | Small facts, such as the draft's version |

After the s10 test I looked inside and found the draft, and **many** rows in `rate_calls`. That looked strange, but it is right:

- `request` is every message from the app, even one that only loads the list of tools.
- `write` is a tool that changes something.
- `search` is a tool that searches.

Old rows are deleted when the next call arrives. So when nobody is calling, the last ones stay there.

### The events

| Event | When | What this step added |
| --- | --- | --- |
| `order.created` | An order is saved | Its journey can be followed in a trace, as above |
| `sales.threshold_reached` | The month's sales reach the target | Nothing. It keeps its old name, because apps subscribe to it by name |

## The screenshots: the evidence

[claude.png](claude.png) and [chatgpt.png](chatgpt.png) are the two main ones. They ask the same question in both apps, after the chart was fixed.

![Top products in Claude, with whole amounts](claude.png)

### The checks

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [ci.png](ci.png) | Both jobs are green on commit db1c15b | The tests and the architecture check pass on the deployed code |
| [evals.png](evals.png) | 27 of 30 prompts passed every time | The model mostly chooses well, and I show the three that don't |
| [evals_login.png](evals_login.png) | The Allow page for "Stockroom evals (read only)" | The eval script can only read. The page also warns that nobody checked this app |
| [cf-events.png](cf-events.png) | Cloudflare's Observability page: 439 events and 0 errors in the last hour, on 30 December | The logs are on |
| [cf-trace.png](cf-trace.png) | One `create_order` call from ChatGPT: 5.79 seconds, of which `tool.call` is 3.45 | I can see where the time went |

![A trace of one create_order call](cf-trace.png)

### The manager's questions

| Question | Claude on the web | Claude Desktop | ChatGPT | What to notice |
| --- | --- | --- | --- | --- |
| Sales month by month | [web-1](claude-web-1.png) | [desktop-1](claude-desktop-1.png) | [chatgpt-1](chatgpt-1.png) | 124 orders in Claude and 125 in ChatGPT: two companies |
| Which city earns the most? | [web-2](claude-web-2.png) | [desktop-2](claude-desktop-2.png) | [chatgpt-2](chatgpt-2.png) | Faisalabad in all three. Rawalpindi differs by Rs 5,460, because Jinnah Stationers is there |
| Have we hit our target? | [web-3](claude-web-3.png) | [desktop-3](claude-desktop-3.png) | [chatgpt-3](chatgpt-3.png) | Without a target, the AI says so and doesn't invent one. Desktop was asked after I had set it |
| The full report for 2025 | [web-4](claude-web-4.png) | [desktop-4](claude-desktop-4.png) | [chatgpt-4](chatgpt-4.png) | **A fail in ChatGPT:** it wrote its own report and didn't use the report tool |
| Our goal is now 2.5 million | [web-5](claude-web-5.png), [form](claude-update-confirmation.png) | [desktop-5](claude-desktop-5.png) | [chatgpt-5](chatgpt-5.png) | Claude shows a form where I type REPLACE. ChatGPT asks in the chat |

### The staff's questions

| Question | Claude on the web | Claude Desktop | ChatGPT | What to notice |
| --- | --- | --- | --- | --- |
| What did Data Darbar buy in October? | [web-6](claude-web-6.png) | [desktop-6](claude-desktop-6.png) | [chatgpt-6](chatgpt-6.png) | The same two orders everywhere |
| Anything new? | Not included, because it showed my own emails | **A fail**, no picture | [chatgpt-7](chatgpt-7.png) | ChatGPT also searched the news |
| 25% off for a new customer? | [web-8](claude-web-8.png) | [desktop-10](claude-desktop-10.png) | [chatgpt-8](chatgpt-8.png) | **Different and both right:** Company A allows 20%, Company B 10%. Each company has its own policy |
| 2 Oak Office Desks | [web-9](claude-web-9.png) | [desktop-8](claude-desktop-8.png) | [chatgpt-9](chatgpt-9.png) | The form is filled in, and nothing is saved |
| Items one by one, on the phone | [web-10](claude-web-10.png) | [desktop-11](claude-desktop-11.png) | [add-draft](chatgpt-add-draft.png) | After the new wording. The pictures of the first fails are in commit 137b50c |
| Bin the order | [web-12](claude-web-12.png), [form](claude-desktop-12.png) | In the server's log | [question](chatgpt-clear-confirmation.png), [done](chatgpt-draft-clear.png) | It always asks first |
| Email Data Darbar | [web-11](claude-web-11.png) | [desktop-9](claude-desktop-9.png) | [chatgpt-12](chatgpt-12.png) | Nobody sent anything. Claude even noticed that they never ordered a desk |

### Asking before acting

| Action | Claude | ChatGPT |
| --- | --- | --- |
| Save an order in the chat | [Type SAVE](claude-create-order-confirmation.png) | [Confirm and save order](chatgpt-order-creation-confirmation.png) |
| Invite a person | [Type their email](claude-member-invite.png) | [I confirm this invitation](chatgpt-confirmation-member-invite.png) |

The pictures from the oracle and browser check are in [verification/browser/](verification/browser/results.md).

## Tradeoffs, and what if I'm wrong?

The decisions themselves are under [My decisions](#my-decisions). This is what they cost.

| Decision | What I gain | What it costs | If my assumption is wrong |
| --- | --- | --- | --- |
| Keep every log and trace | I can find any single call | It fills Cloudflare's free 0.5 GB a day | With a lot of traffic, new logs stop until midnight UTC. Then I keep fewer traces first |
| No arguments in the logs | No customer data can leak | I see *which* tool was refused, but not *what* was sent | Then I need the person to tell me what they typed |
| One fixed word for each kind of error | I can count and filter them | A new kind of error needs a new word | It shows up as `unexpected`, and I look closer |
| Tests on a throwaway Postgres | No secrets on GitHub | It isn't Neon itself | A problem that exists only on Neon would be found in the live check, not in CI |
| Evals with one model | Cheap and repeatable | ChatGPT chooses differently | It did. That is why the manual pass exists |
| The architecture check searches text | Fast and easy to read | It can miss a clever trick | The cross-tenant tests are the second net |
| A new address for each widget version | People see the new chart | The connector must be refreshed once | An old address still opens today's widget |
| Keep all 27 tools | Each step can still be tested | A longer list for the model to read | Some prompts may go to the wrong tool. The evals would show it |

## Gotchas

| Gotcha | What happened | What I learned |
| --- | --- | --- |
| **A green test can depend on my computer** | A bug hid behind a slow connection for four steps, until CI ran next to its database | Run the tests somewhere else too |
| **Deployed doesn't mean visible** | Both apps showed the old chart after the deploy | Refresh the connector after a change, and give a changed file a new address |
| **Two identical companies hide a leak** | Both had the same 124 orders | Make them different before testing |
| **A read-only token is still a key** | The evals sign in like an app does | It can only read, lasts an hour, and is never committed |
| **Logs on doesn't mean traces on** | They are two separate settings | Check both in `cloudflare.config.ts` |
| **`tail` shows only what happens now** | I started it after my calls, and saw nothing | For the past, use the query in `OBSERVABILITY.md` |
| **A queued check isn't a failed check** | GitHub kept my run waiting for almost two hours, because it had no computer for it | Look at the status before blaming the code |
| **The same prompt can go both ways** | Claude Desktop failed once and then passed | One try proves little |

## Observations and abnormalities

- **The evals passed and the apps failed.** Before I changed the server's instructions, the model chose `add_to_draft` 3 times out of 3 in the eval, and in none of the three apps. The eval always shows the model all the tools. An app may open them only when the model asks. I can't see inside the apps, so this is the likely reason, not a proven one.
- **ChatGPT corrected itself.** Its first `add_to_draft` was refused, most likely because it wrote "Lamps" and the product is called "Lamp". It searched for the product, and then it worked. A clear error message is also a kind of help.
- **ChatGPT was slower.** Most likely because of distance: its calls ran in Auckland, far from the database.
- **Three of the evals still don't pass every time.** I left them, because the model was being careful, or, for the email, looked up the orders first.
- **An old skill error.** Claude once said that a skill couldn't be loaded, because it didn't know that my server supports skills. Later it loaded without any change from me. It had probably remembered old facts about the server.
- **Month names touch each other** in the narrow chart in Claude. The numbers are right, so I left it.

## How this step fits with the earlier ones

| Step | What it built | What step 17 does with it |
| --- | --- | --- |
| 5 to 7 | Neon, row-level security, companies | Times every transaction, and proves again that companies stay apart |
| 8 | Search by meaning | Checks that each company gets its own policy |
| 9 | Widgets | Compares the number on the screen with mine, and gives each version its own address |
| 10 | Skills | Sees whether the apps really load them |
| 11 | Durable Objects | Shows them in the trace |
| 12 and 15 | Queues and events | Follows one `requestId` from the tool into the background |
| 13 and 14 | The report Workflow and Tasks | A span for each step, so a slow one stands out |
| 16 | The audit log and the guards | Adds a second log. The audit log says **who did what**. The new one says **what broke and how slow it was** |

**About the Workflow:** a report is not one long call. The tool starts it and answers in about a second. The Workflow then does its steps by itself, waits up to 7 days for an admin, and publishes. So "waiting" in the dashboard is not a fault.

## What could be better (not built)

| Idea | Why it would be better | Why I didn't |
| --- | --- | --- |
| Real alerts | Today somebody must look at the dashboard. `OBSERVABILITY.md` only lists what to alert on | Nobody works on call for this server yet |
| An eval that hides the tools at first, as the apps may do | It could have caught the s10 problem | It would be my guess of how the apps work |
| Evals on every change to a description | A worse wording would be stopped before a deploy | Every run costs money, and needs a key on GitHub |
| Try each prompt five times in each app | One try proves little | It took me days to do it once |
| Fewer trips to the database in one `create_order` | It takes 6.5 seconds, mostly waiting | It is correct today, and changing it needs its own tests |
| Break Neon or a queue on purpose, in a test copy | Several rows of the failure table are read from the code, not seen | It needs its own test server |
| Check with a normal member, not only admins | The browser and oracle checks used two admins | The automatic tests cover members |

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
