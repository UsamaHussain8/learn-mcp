# Step 13 notes: Cloudflare Workflows (durable sales reports)

**Live MCP URL:** https://learn-mcp-step-13.usamahussain2.workers.dev/mcp

> 🏬 **Stockroom's ask:** Year-end sales reports take minutes to build and wait for a manager's approval before they are published. Stockroom wants these jobs to survive crashes and let the model check on them.

## The story in one paragraph

In step 12 the server learned to hand work to the background with a queue: many small, independent pieces (import rows) handled by a consumer in any order. A yearly sales report is a different kind of job. It is **one job with steps in a fixed order**: read the year's orders, add them up, save the result, then **wait**, maybe for days, until an admin approves it, and only then publish. A queue can't wait for a person, and one tool call can't run for days. So in this step the server got a **Cloudflare Workflow**, `SalesReportWorkflow`. A user says "start a sales report for 2026". The tool `start_sales_report` writes down who asked, starts a Workflow run and answers at once with a `report_id`. Cloudflare then runs the steps in the background and **saves the result of every finished step**, so a crash, a redeploy or a failed database call never sends the run back to the start. After the report is saved, the run goes to sleep at `wait for approval`. When an admin calls `approve_report`, the run wakes up, **checks again in the database** that the admin is still an admin and the requester is still a member, and publishes. Anyone can follow it with `get_report_status`.

## What I added, at a glance

| Added | What it is | Why it's here |
| --- | --- | --- |
| `SalesReportWorkflow` | A Cloudflare Workflow class (`src/reports/workflow.ts`) with named steps | One long job that survives crashes and waits, without keeping a tool call open |
| `start_sales_report` tool | Any member: records the run in Neon, starts the Workflow, returns the `report_id` at once | Start the report without the chat waiting |
| `get_report_status` tool | Read-only: the current step, waiting or not, how it ended (published, refused or expired), errors, and the headline numbers | Follow the run, see the result |
| `approve_report` tool | Admins only: sends the approval event to a waiting run of the same company | The sign-off that lets the run publish |
| Neon tables `report_runs` and `sales_reports` (migration `0015_sales_reports.sql`) | One row per run (who, which year, which step, outcome), and one row per saved report (totals as JSON, who approved, when) | Ownership checks, progress, and the business record of the report |
| `exports.workflow(...)` in `cloudflare.config.ts` | Declares the Workflow `learn-mcp-step-13-sales-report` and its retention (3 days) | Cloudflare knows the class and keeps finished runs for 3 days |
| `bindings.workflow(...)` as `SALES_REPORTS` | A binding from the Worker to its own Workflow | The tools use `env.SALES_REPORTS.create()`, `.get()`, `.status()`, `.sendEvent()` |
| New tests | `test/reports/report-steps.test.ts` and `test/reports/report-tools.test.ts`, plus the new tools added to the rate-limit and cross-tenant suites | Proof for retries, idempotency, refusal, timeout and tenant isolation |

**Technology new in this step:** Cloudflare Workflows: durable execution, `step.do` with retries and timeouts, `step.waitForEvent`, `NonRetryableError`, instance status, and `sendEvent`. Everything else was already there: Better Auth and D1 for sign-in, Neon through Hyperdrive with row-level security, the tenant router (step 7), the `UserState` Durable Object (step 11, used here only for the rate limit) and Queues (step 12, not used by the report).

## Workflows in plain words

| Word | What it means here |
| --- | --- |
| **Workflow** | The class `SalesReportWorkflow`: the recipe for a report |
| **Instance** or **run** | One report being made. Its ID is the `report_id` (a random UUID made by `start_sales_report`) |
| **Step** (`step.do("name", fn)`) | One named piece of work. When it finishes, Cloudflare **saves what it returns**. Only plain data can be saved (numbers, text, lists, objects), at most 1 MiB per step |
| **Replay** | Cloudflare doesn't keep `run()` running between steps. Each time the run wakes up (after a retry, an approval, a crash or a redeploy), it calls `run()` **from the top**. Every step that already finished hands back its saved result instantly instead of running again |
| **Why code outside a step can run again** | It isn't saved, so every replay runs it again. An email sent between two steps would be sent once per replay. That's why everything that touches Neon or D1 is inside a step, and the code between steps only uses saved results |
| **Retry** | A step that throws is tried again. Our database steps: 5 more tries, 10 s, 20 s, 40 s… apart, at most 2 minutes per try |
| **`NonRetryableError`** | Thrown when trying again can't help (the person left the company, bad params). The step stops at once |
| **`step.waitForEvent`** | The run sleeps until an event of the right type arrives (here `report-approved`), or the timeout passes (here 7 days) |
| **Retention** | How long Cloudflare keeps a finished run (its params, every step's saved result, its output) so you can inspect it. Mine: 3 days |

## The major code changes

If you only read six pieces of code, read these. They carry almost every feature of this step.

| # | Function | File | What it does, in one breath |
| --- | --- | --- | --- |
| 1 | `SalesReportWorkflow.run()` and `report()` | `src/reports/workflow.ts` | **The recipe.** Checks the params, then runs: check access, read orders page 1…N, compute totals, save report, wait for approval, publish report. A refusal anywhere is caught, recorded, and the run ends as refused |
| 2 | The `start_sales_report` handler | `src/tools/start-sales-report.ts` | Rate limit, year check, builds the **tenant envelope** from the verified token, records the run in Neon **first**, then `env.SALES_REPORTS.create({ id: reportId, params })` and answers at once |
| 3 | `readOrdersPage()` | `src/reports/steps.ts` | One page (up to 1,000 order lines) of the year through the tenant router, sorted by `(order_id, product_id)` with keyset paging, revenue worked out in cents from the price actually paid |
| 4 | `computeTotals()` | `src/reports/totals.ts` | Pure arithmetic over the saved pages: overall, all 12 months, the top 50 products and top 50 customers, the rest as "others" |
| 5 | `saveReport()` and `publishReport()` | `src/reports/steps.ts` | Save: re-check membership, then **upsert** the report row keyed by the run's ID. Publish: re-check the approver is still an **admin** and the requester still a **member**, then set `approved_by` and `published_at` once |
| 6 | `describeRun()` | `src/tools/get-report-status.ts` | Puts the Neon records (owner, step, outcome, saved report) and Cloudflare's status (running, waiting, complete, errored) together into one answer |

## The files, and what each important piece does

### The Workflow

| File | Piece | What it does |
| --- | --- | --- |
| `src/reports/workflow.ts` | `class SalesReportWorkflow extends WorkflowEntrypoint` | The Workflow. Exported from `src/index.ts` so Cloudflare can find it |
| | `run(event, step)` | Checks `event.payload` against `ReportParamsSchema` (bad params give `NonRetryableError`, which is why the dashboard's **Trigger** button fails, see Gotchas). Checks the run ID equals the `reportId`. Calls `report()`. If a refusal comes out, runs the step `record refusal` and returns `outcome: "refused"` |
| | `report(params, step)` | The six main steps in order. The page loop stops on a short page (`page.next` is null) or refuses after `maxPages` |
| | `DATABASE_STEP` | The retry setting for database steps: `{ retries: { limit: 5, delay: "10 seconds", backoff: "exponential" }, timeout: "2 minutes" }` |
| | `noRetryIfRefused()` | Inside a step, turns our `ReportRefused` into `NonRetryableError`, so a refusal doesn't waste 5 retries |
| | `refusalReason()` | Finds "Stopped: …" or "Refused: …" in the error that comes back out of `step.do`. Cloudflare adds a prefix ("Error: NonRetryableError: …"), so it searches anywhere in the message, not just the start |
| | `EXPIRED_REASON`, `ReportRunOutput` | The text saved when nobody approves in 7 days, and the shape of the run's final output |
| `src/reports/steps.ts` | `ReportRefused` | Our error for "this person can't have this any more". Its message always starts with "Stopped:" or "Refused:" |
| | `defaultReportDeps()` | The two lookups: `lookupRoute` (which database the company is on) and `lookupRole` (the person's role in D1 **now**). Tests swap them for fakes |
| | `mayReport(role)`, `mayApprove(role)` | Any member may have a report. Only an admin may approve one |
| | `note(db, p, step)` | Writes the step's name to `report_runs.current_step`, inside the step's own transaction. If there's no such run for this person in this company, it refuses |
| | `checkAccess(p)` | Step 1: re-checks membership in D1 and notes "check access" |
| | `readOrdersPage(p, after, …)` | Step 2: described above. Returns lines in a compact form (`o` order, `m` month, `p` product, `c` customer, `q` quantity, `r` revenue in cents) plus the names once per page, and `next`, the cursor |
| | `saveReport(p, totals, read)` | Step 4: membership again, then `INSERT … ON CONFLICT (org_id, report_id) DO UPDATE … WHERE requested_by matches`, then notes "wait for approval" |
| | `publishReport(p, approval)` | Step 6: approver must be admin, requester must be member (both from D1 now), then `markPublished` and `recordOutcome("published")` |
| | `endRun(p, outcome, reason)` | The steps `record refusal` and `record expiry`: records how the run ended |
| `src/reports/totals.ts` | `computeTotals(year, pages)` | Step 3. `ranked()` sorts by revenue and breaks ties by ID, so the result never depends on luck |
| `src/reports/params.ts` | `REPORT_LIMITS` | `linesPerPage: 1000`, `maxPages: 200`, `topN: 50` |
| | `ReportParamsSchema` | The run's input: the tenant envelope (`orgId`, `userId`, `requestId`), `reportId`, `year` |
| | `ReportTotalsSchema` | The shape of the saved report |
| | `APPROVAL_EVENT`, `APPROVAL_TIMEOUT`, `ApprovalEventSchema` | `"report-approved"`, `"7 days"`, and the event payload `{ approverId, requestId }`, checked like any input |
| `src/reports/store.ts` | `recordRun`, `noteStep`, `readRun`, `readReport`, `recordOutcome`, `markPublished`, `readCompanyRun` | All the SQL on `report_runs` and `sales_reports`, always with the company as `$1`, inside a `forTenant` transaction. `recordOutcome` and `markPublished` only write while the value is still empty, so the first result sticks |

### The tools

| File | What it does |
| --- | --- |
| `src/tools/start-sales-report.ts` | Input: `year` (optional, 2000 to 2100, not in the future), `.strict()` so a smuggled company ID is refused. Annotations: not read-only, not destructive, **not idempotent** (two calls make two runs), closed world. Counts against the write rate limit |
| `src/tools/get-report-status.ts` | Input: `report_id` (optional: your newest). Read-only and idempotent. Order matters: it finds the run in Neon **for you only**, then asks Cloudflare for the status, then reads Neon **again** (see Bug 1 below). `safeError()` shows only our own worded errors, never a raw database error |
| `src/tools/approve-report.ts` | Input: `report_id`. Admins only. Finds the run **in the admin's own company** (`readCompanyRun`), refuses if it has ended or isn't at "wait for approval" yet, then `instance.sendEvent({ type: "report-approved", payload: { approverId, requestId } })`. Annotations: not read-only, not destructive, idempotent (the run takes the first approval only) |

### The smaller changes

| File | What changed |
| --- | --- |
| `cloudflare.config.ts` | `exports.SalesReportWorkflow = exports.workflow({ name: "learn-mcp-step-13-sales-report", defaultRetention: 3 days })` and `env.SALES_REPORTS = bindings.workflow({ name, worker: "learn-mcp-step-13", exportName: "SalesReportWorkflow" })`. Worker name, D1, KV, Hyperdrive and queue names all moved to step 13. `compatibilityDate` 2026-12-21 |
| `src/index.ts` | `export { SalesReportWorkflow }` so the runtime finds the class |
| `src/server.ts` | Registers the three tools. Server name `learn-mcp-step-13` |
| `db/migrations/0015_sales_reports.sql` | `report_runs` and `sales_reports`, both with row-level security **forced** on `org_id`, no TRUNCATE, and only SELECT, INSERT, UPDATE for `stockroom_connector` (no DELETE: reports are kept as a record) |
| `package.json` and scripts | Renamed to step 13 (`db:seed:step-13`, `.dev.vars.step-13`…). No dev-mode script, on purpose (see "The dev Worker") |
| `test/database.ts` | Test Neon branches are now named `step13-test-…` |

## Which account and which database each client uses

I checked these in the step 13 D1 (`learn-mcp-step-13-auth`) and in Neon, read-only.

| Client | Signed in as | Company (org ID) | Tier and database | Run I made |
| --- | --- | --- | --- | --- |
| Claude | `usamahussain@example.com` (admin) | Usama Hussain's company (`DgYr…MABg`) | **Shared**: `neondb` on the `step-13` Neon branch, through `HYPERDRIVE`, kept apart by row-level security | `9d5d740d…`, published |
| ChatGPT | `faizan@example.com` (admin) | Faizan ul Islam's company (`4YS2…bpoA`) | **Dedicated**: `stockroom_dedicated_1` on the `step-13` branch, through `HYPERDRIVE_DEDICATED_1` (the `tenants` table says so) | `eac86485…`, published |

The two runs landed in **different databases**: Claude's `report_runs` and `sales_reports` rows are in the shared database, ChatGPT's are in the dedicated one. The tools never knew which; the tenant router chose. Both companies were seeded with the same demo data, which is why both reports say 124 orders, 707 units and 5,334,580 revenue.

## The dev Worker, and Shaharyar (carried over from step 12)

**The dev Worker (step 12 only).** In step 12 I added a second deploy target, `learn-mcp-step-12-dev`, with its own Neon branch `step-12-dev`, its own Hyperdrive configs, KV and two queues, but the **same D1** as step 12. Why: on the graded Worker the queue emptied in a second, so I couldn't pause it, watch the backlog or try failures without touching graded data. When testing was done I **put the code back** (`cloudflare.config.ts`, the `dev:deploy` script and `src/index.ts`) so the committed step 12 has one Worker. The dev resources still exist on Cloudflare and Neon; no code points at them.

**Step 13 has no dev mode, on purpose.** When I copied step 12 to step 13, I asked Claude **not** to copy the dev target. It was only for testing step 12, and copying it would mean more resources to create and clean up. Step 13 has one Worker, `learn-mcp-step-13`.

**Shaharyar (`shaharyar@example.com`).** Created in step 12 to prove run-time authority: the person who *started* an import had to lose their rights mid-run, and I didn't want to demote my main account. I invited him, created his account on the dev Worker's sign-in page, marked his email verified in D1 (the server sends no verification email), made him admin, started a 601-line import, then demoted him. The import stopped exactly as designed. His account lives in **step 12's** D1 (`learn-mcp-step-12-auth`), which both step 12 Workers share. It is **not** in step 13's D1, which only has my two accounts above. So in step 13 the "approver lost admin" and "requester left" cases are proved by tests (see Tests), not live.

## Following one request: the happy path

Claude's run `9d5d740d…` (Usama Hussain's company, shared database), from the screenshots and the run's Step History.

| # | What happens | Where it leaves a mark | Evidence |
| --- | --- | --- | --- |
| 1 | I ask Claude "Start a sales report for 2026 and tell me the report_id". Claude calls `start_sales_report` | One `POST /mcp` | `claude.png` |
| 2 | The tenant module verifies the token and re-reads my role in **D1** | D1 is only read | — |
| 3 | `checkWriteLimit` asks my **UserState Durable Object** for a slot | One row in the DO's `write_calls` table (just a timestamp) | — |
| 4 | `recordRun` writes the run to **Neon** before starting it | `report_runs`: one row, `current_step` empty, `outcome` NULL | — |
| 5 | `env.SALES_REPORTS.create({ id, params })` starts the run. The tool answers with the `report_id` | Cloudflare: a new instance, status queued then running | `claude.png`, `cloudflare-worker-status.png` (Input params show the tenant envelope) |
| 6 | `check access-1` (18:01:17 UTC, 407 ms): membership in D1, note the step | `report_runs.current_step = "check access"` | `workflow-completed.png` |
| 7 | `read orders page 1-1` (180 ms): 212 order lines, a short page, so the loop stops | Cloudflare saves the page as the step's result. Neon is only read | `workflow-completed.png`, `neon-sales.png` (`lines_read 212`, `pages_read 1`) |
| 8 | `compute totals-1` (36 ms): pure arithmetic | Saved at Cloudflare | `workflow-completed.png` |
| 9 | `save report-1` (418 ms): membership again, upsert the report, note "wait for approval" | `sales_reports`: one row with the totals. `current_step = "wait for approval"` | `neon-sales.png`, `neon-report-status.png` (ChatGPT's run at this moment) |
| 10 | `wait for approval-1` starts (18:01:18). The run goes to sleep | Dashboard: **Waiting 1** | `cloudflare-worker-status.png`, `claude-report-status-1.png` |
| 11 | I ask Claude to check. `get_report_status` already says saved and waiting, with the headline numbers | — | `claude-report-status-1.png` |
| 12 | I ask Claude to approve. `approve_report` finds the run in my company and sends `report-approved` | One more `write_calls` row in my DO | `claude-report-approval-and-summary.png` |
| 13 | The run wakes up, replays (every finished step is skipped), the wait returns the event (18:14:09, after 12 min 50 s) | — | `workflow-completed.png` |
| 14 | `publish report-1` (640 ms): approver still admin? requester still member? Then publish | `sales_reports.approved_by` and `published_at` set, `report_runs.outcome = "published"`, `current_step = "publish report"` | `workflow-completed.png` (Output: `outcome "published"`, `approved_by`, `published_at 2026-12-22T18:14:09Z`) |
| 15 | The run ends: **Completed**, 6 steps, wall time ~12 min 52 s, **CPU time ~66 ms** | Dashboard: Complete 1 | `cloudflare-worker-result.png`, `workflow-completed.png` |

**What did *not* change:** KV is not touched by reports (it only caches company settings). D1 is only read. Nothing is written to D1. No queue is used.

## The screenshots: the evidence

### Claude (Usama Hussain's company, shared database)

| Screenshot | What it shows |
| --- | --- |
| `claude.png` | "Start a sales report for 2026…": the report started, `report_id 9d5d740d…`, running in the background. Claude adds that 2026 isn't over yet, so the figures may not cover the full year |
| `claude-report-status-1.png` | On the first check it was **already saved and waiting for approval** (the whole read-and-add-up took about a second), so Claude couldn't see the earlier steps. Headline: 124 orders, 707 units, 5,334,580.00 revenue, best month October 2026, top product Oak Office Desk, top customer Faisal Home Centre. Claude doesn't approve on its own: it asks me |
| `claude-report-approval-and-summary.png` | I ask it to approve. The approval goes through, and the report shows **published**. The next status check still showed waiting, and about 20 seconds later published: the wake-up and publish step take a moment. Claude notes "no currency given" |

### ChatGPT (Faizan ul Islam's company, dedicated database)

| Screenshot | What it shows |
| --- | --- |
| `chatgpt.png` | "@ Stockroom MCP Step 13 Start a sales report for 2026…": **Report started**, `report_id eac86485…`, processing in the background |
| `chatgpt-2-workflow.png` | "Check on that report…": **Waiting for approval**, with the same numbers and `current step: wait for approval`. ChatGPT didn't approve on its own |
| `chatgpt-workflow-status.png` | The status as a table: Status Waiting, Current step Wait for approval, Finished No, Awaiting admin approval Yes, Error None |
| `chatgpt-sales-report.png` | The report as cards: "Report successfully generated… a company administrator needs to approve the report using `approve_report`. The report is saved, but it has not yet been published." |
| `chatgpt-publish-approve-report.png` | After "Approve that report…": **Successfully published**. Status Complete, Outcome Published, Finished Yes, Awaiting approval No |
| `chatgpt-approved-report-summary.png` | The final report: revenue, orders, units, highlights. Saved December 22, **published December 23, 14:37:25 UTC** (it waited almost 20 hours for my approval, and the run slept the whole time) |
| `chatgpt-other-user-workflow-not-found.png` | ChatGPT, as Faizan, asks for **Claude's** run `9d5d740d…`: **"No report was found among the reports you started."** The same answer a made-up ID gets, so it gives nothing away |

### Neon

| Screenshot | What it shows |
| --- | --- |
| `neon-report-status.png` | `report_runs` in the dedicated database while ChatGPT's run waited: `report_id eac86485…`, `requested_by` Faizan's user ID, year 2026, `current_step "wait for approval"`, `outcome NULL` |
| `neon-sales.png` | `sales_reports` for the same run: `totals` as JSON (`overall: units 707, orders 1…`), `lines_read 212`, `pages_read 1` |

### Cloudflare dashboard

| Screenshot | What it shows |
| --- | --- |
| `cloudflare-worker-status.png` | Workflows, `learn-mcp-step-13-sales-report`, Instances: **Waiting 1**, the run `9d5d740d…` waiting. On the right, Cloudflare draws the **shape of my code**: a `try` around `report()` (6 steps inside) and a `catch` with the step `record refusal`. The **Trigger** button is here (see Gotchas) |
| `cloudflare-worker-logs.png` | A Workers log line for the run: `eventType "workflow"`, `entrypoint "SalesReportWorkflow"`, `workflowName`, `instanceId`, and `rpcMethods` listing the calls made (`run`, `do`, `waitForEvent`, …). The Workflow runs **inside my step 13 Worker** |
| `workflow-completed.png` | The run's page: **Completed, 6 steps, wall time ~12 min 52 s, CPU time ~66 ms**. Input params (the tenant envelope, `reportId`, `year`), Output (`outcome published`, `approved_by`, `published_at`), and the **Step History** with each step's start, end and duration. `wait for approval-1` is tagged "wait for event" and lasted 12 min 50 s |
| `cloudflare-worker-result.png` | The instances list after it finished: **Complete 1**, Waiting 0 |

## Design decisions and tradeoffs

- **A Workflow, not a queue.** A queue is for many independent pieces in any order (step 12's import rows, processed 5 batches at a time). A report is one job in a fixed order with a wait for a person. A queue has no way to wait days for an approval; a Workflow does it with one line and costs nothing while it sleeps.
- **Record the run in Neon *before* starting it.** Cloudflare's run knows nothing about companies: anyone who knows a run's ID could read its status through the binding. So `report_runs` says whose run it is, and `get_report_status` only asks Cloudflare about a run it has found for **you, in your company**. Every step also checks the run is recorded for this person (`note()`), so a run started some other way can't act for anyone.
- **The run's ID is the report's ID.** One ID ties the run, the `report_runs` row and the `sales_reports` row together. The Workflow refuses if they differ.
- **Small steps, each safe to run twice.**
  - check access and read page only **read**.
  - compute totals is arithmetic over saved results.
  - save report is an **upsert keyed by the run ID**: a retry writes the same row, never a copy.
  - publish only fills `approved_by` and `published_at` while they are empty, so a retry keeps the first approval.
  - `recordOutcome` only writes while `outcome` is empty, so the first way a run ended is the one that stays.
  - Noting the step sets an absolute value, so writing it twice is the same as once.
- **Pages of 1,000 lines, keyset paging.** Each page result must stay under 1 MiB (1,000 lines is about 80 KB). Keyset paging (`WHERE (order_id, product_id) > (last ones)`) makes page 100 as cheap as page 1. The cap is 200 pages (200,000 lines), far inside the free plan's 1,024 steps.
- **Revenue in cents, from the price paid.** `quantity × unit_price` from `order_items` (what the customer paid that day, not today's list price), rounded in Postgres, added as whole cents, so no floating-point drift.
- **Retry only what may work later.** Database steps retry 5 times with growing gaps. A refusal or bad params use `NonRetryableError`: trying again would fail the same way.
- **Re-check people right before writing.** Membership in check access and save; approver-is-admin and requester-is-member right before publishing. Never trust a role captured when the run started (AGENTS.md, "Authority at run time").
- **A refusal ends the run as "complete, refused", not "errored".** Refusing is a result, with a reason the user can read, not a crash. "Errored" is kept for real failures (Neon down past every retry, a bug).
- **7-day approval timeout, 3-day retention.** Long enough for a busy admin; after that the run ends as expired. Cloudflare then keeps the finished run 3 days for inspection. The Neon rows stay for good.
- **`bindings.workflow` as well as `exports.workflow`.** Cloudflare's config types say a Worker can reach its **own** Workflow through `ctx.exports` without a binding (that's how `UserState` is reached), and that `bindings.workflow` is meant for a Workflow in **another** Worker. The step's prompt asked for a binding, so `SALES_REPORTS` points at this same Worker's export. It works (deployed and tested), but it's an extra entry the platform doesn't need. Observation for later: the `ctx.exports` way is the simpler one.

## Gotchas I now understand

- **"Saves them" doesn't mean saving to my database.** `read orders page 1` reads lines from Neon into the Worker's memory and **returns** them. Cloudflare's Workflows engine then keeps that return value in **its own storage for this run**. Nothing is written back to Neon until `save report`, and then only the small summary. Why copy data I already have? It's the checkpoint: after a crash, a redeploy or a 7-day sleep, a replay reuses the saved pages instead of reading Neon again, and an order added mid-run can't make page 2 disagree with page 1.
- **Where is that storage?** Inside Cloudflare, one private store per run, managed by Cloudflare. There's no table to open; I can only see it with `npx cf workflows instances get <id>` or the dashboard's run page. Limits: 1 MiB per step result, 100 MB per run on the free plan. It is deleted after the retention period.
- **What Cloudflare keeps for 3 days:** the params, every step's saved result (including **every order line** of every page), each step's status and attempts, errors, and the output. For an expired run this only helps me see what happened.
- **No queue anywhere in this step.** The report reads pages one after another inside one run. It isn't large: at most 200 pages, and each page read takes well under a second (180 ms on mine).
- **The Durable Object isn't part of the report.** The report never touches `UserState`. The `write_calls` rows I saw come from the **rate limit**: `start_sales_report` and `approve_report` are write tools, so each call adds one timestamp row. `get_report_status` is read-only and adds none.
- **The dashboard's Trigger button fails at once, and that's correct.** It starts a run with no params (or whatever JSON I type). `run()` checks the params first, finds no tenant envelope, and throws `NonRetryableError("This report run was started with params it can't use.")`. Nothing is read or written. I saw this as an **errored** run with an ID starting `cf_3b0b…`, created from the API on 23 Dec. Only `start_sales_report` can start a real run, because only it builds the tenant envelope from a verified token and records the run first. If Trigger worked, anyone with dashboard access could make a report for any company by typing its ID.
- **"canceled" and "ok" in the Workers logs are not step results.** Each log entry is one **invocation** of my Worker (one time Cloudflare ran my code). A run is several invocations, one per wake-up. When the run reached `wait for approval`, the engine put it to sleep, which ends that invocation: logged as **canceled**. It's expected, not an error. When the approval arrived, a new invocation replayed the run and published: **ok**. For what each step did, `instances get` (or the Step History) is the truth.
- **Very low CPU, long wall time.** 66 ms of CPU against 12 min 52 s of wall time: almost all of it was sleeping, waiting for me. Sleeping is free.
- **The first status check already said "waiting".** The read-add-save part took about one second, so I never saw "running". To see steps one by one, I'd need a year with many pages.
- **Approval shows up a few seconds late.** `approve_report` only *sends* the event. The run has to wake up, replay and run `publish report` (640 ms). Claude's next check still said waiting; about 20 seconds later it said published.
- **An admin approved their own report.** On both runs, `approved_by` equals `requested_by`. Nothing stops an admin from asking for a report and approving it themselves. Fine for a demo, but not a real "second pair of eyes".
- **ChatGPT added things the server didn't send.** "PKR" and "Average order value PKR 43,021" in `chatgpt-approved-report-summary.png` came from ChatGPT, not from `get_report_status` (the report has no currency, as Claude said). Worth knowing when you use a screenshot as evidence.
- **The admin needs the `report_id` from somewhere.** `get_report_status` shows only your own runs, and there's no "list reports waiting for my approval" tool. An admin approving a colleague's report needs the colleague to send them the ID.
- **`npx cf workflows instances list --workflow-name learn-mcp-step-13-sales-report`** lists the runs; **`npx cf workflows instances get <id> --workflow-name …`** shows one run's steps, attempts and output. The dashboard's Instances page shows the same thing.

## What happens when something goes wrong

| If… | Tool | Neon | Workflow run | Durable Object |
| --- | --- | --- | --- | --- |
| More than 20 write calls in a minute | "Rate limit reached… wait N seconds" | Nothing | Not started | Refused calls aren't recorded |
| The year is in the future | Tool error | Nothing | Not started | One write counted |
| Neon is down when `start_sales_report` runs | Database error | No run row | Not started | One write counted |
| Starting the run fails after the row is written | "Couldn't be started… try again" | A `report_runs` row with no run behind it | None. `get_report_status` says it can't be found and didn't finish | One write counted |
| Neon or Hyperdrive drops a connection during a step | — | That step's transaction rolls back | The step is **retried** (10 s, 20 s, 40 s…). Pages already saved aren't read again. If it fails 6 times, the run ends **errored** and `get_report_status` says a step failed after all its retries | — |
| The Worker crashes or is redeployed mid-run | — | Nothing lost | The run resumes on the new code: finished steps are replayed from their saved results | — |
| The requester left the company before save | Status: complete, outcome **refused**, "Stopped: … no longer a member" | Nothing saved, outcome recorded | `record refusal` runs, the run ends | — |
| A member calls `approve_report` | "403 Forbidden: only company admins can approve sales reports" (a tool error inside HTTP 200) | Nothing | Keeps waiting | One write counted |
| The approver was demoted before publish | Status: outcome **refused**, "Refused: … no longer a company admin" | Report stays saved but unpublished | `publish report` refuses, `record refusal`, the run ends | — |
| The requester left before publish | Same, "Refused: the person who asked for this report is no longer a member" | Same | Same | — |
| Nobody approves for 7 days | Status: outcome **expired** | Totals stay saved, unpublished | `record expiry`, the run ends. Cloudflare deletes it 3 days later; the Neon rows stay | — |
| An admin approves twice, or after it ended | "Already ended (published), nothing to approve" | Nothing | The first approval was the one used | One write counted |
| Someone asks for another company's or a colleague's run | "No report … was found among the reports you started" | Nothing read beyond the caller's own rows | Cloudflare is never asked | — |
| An admin of another company tries to approve | "No report … was found in this company" | Nothing | Keeps waiting | One write counted |
| Someone starts a run from the dashboard or the API | — | Nothing | **Errored** at once: "started with params it can't use" | — |
| A forged approval event (approver not in the company) | Status: outcome **refused** | Not published | `publish report` checks D1 and refuses (tested) | — |
| A year with more than 200,000 lines | Status: errored with "This year has more than 200000 order lines…" | Nothing saved | Ends without retries | — |
| Cloudflare's run is gone (past retention) | Status still works from Neon: published, refused or expired | — | — | — |

## Bugs the tests caught while building it (now fixed)

1. **A status read that missed the last step's write.** `get_report_status` first read Neon, then asked Cloudflare. If the run finished between the two, Cloudflare said "complete" while Neon (read a moment earlier) had no outcome yet: "complete, outcome null". Fix: read Neon **again after** asking Cloudflare. A step commits its writes before Cloudflare marks it done, so the second read always sees them.
2. **Refusals were treated as crashes.** A refusal thrown inside a step comes back out of `step.do` as "Error: NonRetryableError: Refused: …", not "Refused: …". The check only looked at the start of the message, so a refused run ended **errored** instead of **refused**. Fix: `refusalReason()` looks for the marker anywhere in the message.

## Observations and abnormalities

1. **Both runs gave identical numbers** (124 orders, 707 units, 5,334,580) because both companies were seeded with the same demo data. They are still separate rows in separate databases (`neon-report-status.png` is the dedicated one).
2. **Stale rows in the shared `tenants` table.** It has three "dedicated" rows: Faizan's company, plus two org IDs that aren't in step 13's D1 at all. They came along when the `step-13` branch was made from `step-12` (they are step 12's companies). Harmless, because nobody can sign in as those companies on step 13, but worth cleaning up.
3. **The run took ~12 min 52 s but used ~66 ms of CPU** (Claude's run). ChatGPT's run slept almost 20 hours before I approved it. Waiting cost nothing.
4. **`save report` retried would change `saved_at`.** The totals stay the same on a retry, but `saved_at` is set to "now" again. Small: the report content never changes.
5. **The approval step doesn't do much yet** (see below).
6. **A full test run failed 12 tests once**, all with "proxy request failed, cannot connect" or "Connection terminated unexpectedly", and took 40 minutes instead of 15. Rerunning the four affected files: **167 of 167 passed**, no code changed. It was the network to the Neon test branch, not the code.

## Things that aren't really doing much yet

- **Admin approval.** Publishing only records `approved_by` and `published_at` and sets `outcome = published`. Nothing else changes: the report was already visible to its requester before approval, and it's still visible only to them after. A sign-off only matters when "published" unlocks something.
- **`bindings.workflow`.** The Worker could reach its own Workflow through `ctx.exports`, as it does `UserState`. The binding is kept because the step asked for it.
- **Keeping the raw order lines at Cloudflare.** The page steps save every line, which is the biggest part of the run's state, and it sits at Cloudflare for 3 days. The run only needs subtotals.
- **The step note "compute totals"** is never shown: compute is pure and doesn't write `current_step`, so status jumps from "read orders page N" to "wait for approval".

## Better options I'd suggest (not built)

1. **Save subtotals per page, not raw lines.** Each page step returns that page's totals by month, product and customer (a few KB instead of ~80 KB), and "compute totals" merges them. Same answer, much smaller state, and no customer order lines held at Cloudflare.
2. **Make "published" mean something.** For example, published reports become visible to every member of the company (a `list_published_reports` tool), and an unpublished one stays private to its requester.
3. **Separation of duties.** Refuse `approve_report` when the approver is the requester, so a report always needs a second person.
4. **A "waiting for my approval" list for admins**, so they don't need the ID sent to them.
5. **Shorter retention (1 day) if a client cares** that order data sits at Cloudflare. Or, with option 1, there's nothing sensitive to keep.
6. **Use `ctx.exports` instead of `bindings.workflow`** for this Worker's own Workflow, like `UserState`.
7. **Clean the stale `tenants` rows** on the step-13 branch.
8. **Stop the dashboard trigger more visibly.** It already fails safely; a log line saying "started without a tenant envelope" would make it obvious in Observability.

## Step 12 compared with step 13

| | Step 12 (Queues) | Step 13 (Workflows) |
| --- | --- | --- |
| The job | Many independent import rows | One report with ordered steps and a wait |
| The background piece | A queue, a consumer and a dead-letter queue | One Workflow run per report |
| Order | Any order, up to 5 batches at once | Strictly one step after another |
| Waiting for a person | Impossible | `step.waitForEvent`, up to 7 days here, free while asleep |
| What happens on failure | The message is retried, then goes to the DLQ | The **step** is retried; finished steps are never redone |
| Where in-flight data waits | In queue messages (up to 4 days) | In the run's saved step results (kept 3 days after it ends) |
| Progress for the user | `imports` and `import_rows` counts in Neon | `report_runs.current_step` in Neon plus Cloudflare's run status |
| Idempotency | `import_rows` key per line | Upsert keyed by the run ID; "only if still empty" for publish and outcome |
| Run-time authority | Role re-checked before every message | Membership at check and save; admin and member re-checked right before publish |
| Durable Object use | Rate limit only: one `write_calls` row per import | Rate limit only: one row per `start_sales_report` and `approve_report`. The run itself never touches it |
| The tenant envelope | Inside every queue message | In the Workflow's params |
| Could the other one do it? | A Workflow could import too (one step per batch), but without parallel batches | A queue could not wait for approval |

Step 11's Durable Object was the **star** (drafts, alarms, the rate limit). In steps 12 and 13 it plays a supporting role: only the rate limit, because the new work lives in a queue (step 12) or in the Workflow's own storage (step 13). A Workflow's state belongs to **one run** and is read only as that run's status; a Durable Object is **live state shared by many requests** for one person (a counter, a draft). They solve different problems.

## Tenant isolation

- The run's params carry the **tenant envelope** (`orgId`, `userId`, `requestId`), built by `start_sales_report` from the verified token. No tool takes a company or user ID (every input schema is `.strict()`).
- Every step's queries go through `forTenant`, so the tenant router picks the company's database and row-level security applies to `report_runs`, `sales_reports`, `orders`, `order_items`, `products` and `customers`.
- `get_report_status` finds runs only for the caller in the caller's company, and asks Cloudflare only after that. A colleague's run, another company's run and a made-up ID all get the same "not found" (`chatgpt-other-user-workflow-not-found.png`, and tests).
- `approve_report` only finds runs in the admin's own company. An admin of another company gets "not found" (tested in the cross-tenant suite).
- Every step checks the run is recorded for this person in this company, so a run started without `start_sales_report` can't act for anyone.
- The same code saved one report into the **shared** database (Claude) and one into the **dedicated** one (ChatGPT).

## Tests

`npm run typecheck` passes. My last full run: **547 tests in 44 files, 535 passed, 12 failed on network errors**; rerunning those four files gave **167 of 167 passed** (23 Dec 2026). The new tests:

| File | What it proves |
| --- | --- |
| `test/reports/report-steps.test.ts` | check access lets a member through and refuses someone who left, or a run that wasn't recorded for this person; every line of the year read **exactly once** across pages; the **same page again** from the same cursor; another company sees no lines; totals match Postgres's own sums; the **same totals however it's paged**; top 50 plus "others"; save writes **one row even when run twice**; nothing saved for someone who left; can't save over another person's report; publish **once** (a retry keeps the first approval); refused when the approver is no longer admin, has left, or the requester has left; only the first outcome is recorded |
| `test/reports/report-tools.test.ts` | Annotations of all three tools; start → waiting → approve → **published**, with the right order count; a second approval says "already ended"; another company and a colleague can't see the run, and another company's admin can't approve it; a forged approval from a non-member ends the run **refused**; the 7-day wait forced to time out ends it **expired**; **a failed step is retried**: "read orders page 1" fails twice, the run still publishes with the exact order count (nothing counted twice) |
| `test/state/rate-limit.test.ts` | `start_sales_report` and `approve_report` are rate-limited like every write tool |
| `test/tenancy/cross-tenant.test.ts` | Attacks on the three report tools: smuggled company IDs are refused, another company's run is never found or approved |

## Submission checklist status

- [x] Fork synced with the bootcamp repo
- [x] All code for this step is in `step-13-cloudflare-workflows/`. Commit and push it in GitHub Desktop.
- [x] No secrets committed: `.dev.vars*` and `.env` are git-ignored.
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works
- [x] Tenant isolation: the tenant envelope in the params, every query through the tenant router, status and approval scoped to the caller's company
- [x] Authority at run time: membership re-checked at check and save; admin and member re-checked right before publish (tests)
- [x] Works in Claude (`claude.png`, `claude-report-status-1.png`, `claude-report-approval-and-summary.png`)
- [x] Works in ChatGPT (`chatgpt.png`, `chatgpt-2-workflow.png`, `chatgpt-publish-approve-report.png`, …)
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection, below
- [ ] Tag `step-13-done` and push it (GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submit, or update my response in, the form

## Practice

Answer Key
1 C, 2 B, 3 A, 4 D, 5 B, 6 B, 7 A, 8 C, 9 A, 10 C, 11 C, 12 A, 13 D, 14 B, 15 B
Correct: 13 / 15 (9 and 15 I got wrong)

## Reflection

- _What I learned_: In this step I learnt how to design a workflow for a sequence of steps (sub-steps for a long task) and how it is different from queues. I also learnt how to keep track of the workflow in cloudflare and its logs.
- _What was hard, and how I got past it_: Understanding how queues do not play a part in this step was a bit hard. I presumed the fetched records from the database for computations would be saved in the queues. However, they are stored in Cloudflare's internal storage. I had some back and forth with Claude for understanding this phase.
- _What I will learn next on my own_: Next I will learn in a bit more detail and try to track the intermediate steps between Workflow initiation and the summary generation, how durable objects are involved etc. I will also learn how to use tasks to get workflow status updates.
