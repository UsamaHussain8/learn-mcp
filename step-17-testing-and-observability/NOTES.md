# Step 17 notes: Testing and observability

Live server: https://learn-mcp-step-17.usamahussain3.workers.dev/mcp

## What I built and how to run it

<to write>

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

## Practice

Practice:

## Reflection

- What I learned:
- What was hard, and how I got past it:
- What I will learn next on my own:
