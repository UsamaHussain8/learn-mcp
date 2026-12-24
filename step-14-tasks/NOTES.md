# Step 14 notes: MCP Tasks (reports the client can follow and cancel)

**Live MCP URL:** https://learn-mcp-step-14.usamahussain2.workers.dev/mcp

> 🏬 **Stockroom's ask:** Stockroom wants its long jobs to appear as standard MCP tasks, so Claude can track progress and fetch the result without Stockroom's own status tools.

## The story in one paragraph

In step 13 the sales report became a Cloudflare Workflow: it runs in the background, survives crashes and waits for an admin. But only *our own* tools understood it. The model had to remember a `report_id` and keep calling `get_report_status`. Imagine every shop inventing its own parcel tracking page. **MCP Tasks** is the shared tracking page: the server hands the client a **task**, and any client that knows the standard can ask "how is it going?" (`tasks/get`), answer a question (`tasks/update`) or stop it (`tasks/cancel`). So in this step I put a standard task on top of the same Workflow, through a new tool, `generate_sales_report`. I also added a progress bar card, a real cancel, and a question before big reports: "this covers more than a year, go ahead?". Then I tested it and met the twist of this step: **the server supports tasks, but Claude and ChatGPT didn't use them yet.** They got the fallback, and I used **MCP Inspector** to see the tasks themselves.

## What I added, at a glance

| Added | What it is | Why it's here |
| --- | --- | --- |
| `generate_sales_report` tool | Starts a report for one year, or several with `to_year` | Gives a **task** to clients that support Tasks, and a `report_id` with the current status to all others |
| `tasks/get`, `tasks/update`, `tasks/cancel` | Three standard MCP methods, answered by the SDK's `TasksExtension` with my `ReportTaskStore` | The client follows, answers and cancels without custom tools. These are **not tools**, so they never appear in the tool list |
| Real progress | The Workflow notes each step it starts, and the server turns that into words and a percentage | "Reading orders: page 1 of 1, 50%" instead of "please wait" |
| Cancellation | Marks the run cancelled in Neon, then terminates the Workflow instance | Stops the work and guarantees nothing is saved |
| Size confirmation | A report over more than a year counts its orders first, then waits up to 24 hours for a yes or no | Nobody starts a very big job by accident |
| TaskStatus widget | A React card: progress bar first, then totals, a monthly chart, top products and top customers | The user watches the report being made in the chat |
| Migrations `0016` and `0017` | New columns and one new outcome on `report_runs` | Tasks need "last updated", "cancelled", the last year and the size |
| New tests | `report-tasks.test.ts`, `report-confirmation.test.ts`, and additions to the widget, rate-limit and cross-tenant tests | Proof for cancel, tenant isolation, confirmation and progress |

**Technology new in this step**

| Technology | Purpose |
| --- | --- |
| MCP **Tasks** extension (`@modelcontextprotocol/server/ext/tasks`) | The standard for long-running work |
| **Elicitation** (form mode) inside a task | The server asks the person a question while the task waits |
| Workflow **`terminate()`** | Stops a run from outside |
| A second **`step.waitForEvent`** | Step 13 used one to wait for approval. Now another one waits for the size confirmation |
| **MCP Inspector** as a Tasks client | The one client I had that showed the task itself |

I also updated `@modelcontextprotocol/server` from 2.4.0 to 2.6.0 and `agents` from 0.34.1 to 0.38.1. No new database, queue, Durable Object class or service was added. Step 14 only has its own copies of the resources step 13 had.

**The tools that follow a report now**

| Tool | From | Its job in step 14 |
| --- | --- | --- |
| `generate_sales_report` | **New** | The main way to ask for a report |
| `start_sales_report` | Step 13 | Kept as a fallback. It starts exactly the same Workflow |
| `get_report_status` | Step 13 | Fallback for clients without Tasks, the widget's source of progress, and the only way to follow the approval |
| `approve_report` | Step 13 | An admin approves a saved report |

## Tasks in plain words

| Word | What it means here |
| --- | --- |
| **Task** | A receipt for work in progress. It has an ID, a status, a message and, at the end, a result |
| **Task ID** | The same value as the `report_id` **and** the Workflow instance ID. One ID, three views |
| `working` | The report is being made |
| `input_required` | The report is waiting for *me* to answer the size question |
| `completed` | The report is **saved**. The numbers are in the result |
| `cancelled` | It was stopped before anything was saved |
| `failed` | It crashed after all its retries, or the run can't be found any more |
| **Polling** | The client asks again and again. My server suggests every 5 seconds |
| **Capability** | On each request a client says what it can do. The server may only send a task to a client that declared Tasks |

## The major code changes

If you only read six pieces of code, read these.

| # | Piece | File | What it does, in one breath |
| --- | --- | --- | --- |
| 1 | `taskOf()` | `src/reports/task-store.ts` | **The translator.** Turns a report run into one of the five task statuses, with its message, form, result or error |
| 2 | `ReportTaskStore` | `src/reports/task-store.ts` | Answers get, update and cancel, only for the person who started the report. It stores nothing of its own |
| 3 | The `generate_sales_report` handler | `src/tools/generate-sales-report.ts` | Checks the client can show the form if one is needed, checks the rate limit, starts the run, returns a task or a status |
| 4 | `cancelRun()` | `src/reports/store.ts` | Locks the run's row in Neon, so a cancel and a save that happen together can never both win |
| 5 | `confirm()` and `measureReport()` | `src/reports/workflow.ts`, `src/reports/steps.ts` | Count the orders, then sleep until the person says yes or no |
| 6 | `TaskStatus` | `widgets/task-status/TaskStatus.tsx` | The card that asks for progress every 3 seconds and turns into the report |

## The files, and what each important piece does

### The task layer (new)

| File | Piece | What it does |
| --- | --- | --- |
| `src/reports/task-store.ts` | `reportTasks(tenant)` | Builds the Tasks extension for one request. The owner of a task is **this user in this company** |
| | `create()` | Reads the run back from Neon and returns the task handle, so the client never gets an ID that can't be found |
| | `get()` | The current task |
| | `update()` | Takes the yes or no, stamps it with the company and user from the verified token, and sends it to the sleeping run as the event `report-confirmation` |
| | `cancel()` | Neon first (`cancelRun`), then `terminate()`. After the report is saved it changes nothing |
| | `confirmationForm()` | Builds the question, with the number of orders and the dates |
| | `#load()` | The lock on the door: another company's task, a colleague's task and a made-up ID all look the same, "Task not found" |
| `src/tools/generate-sales-report.ts` | `canConfirm()` | Does this client support Tasks **and** forms? If not, a multi-year report is refused before anything starts |
| `src/server.ts` | `extensions: [tasks]` | Tells clients that the server supports Tasks |

### The report code (changed)

| File | Piece | What it does now |
| --- | --- | --- |
| `src/reports/workflow.ts` | `report()` | New step `measure report`, and for several years the confirmation wait |
| | `confirm()` | Waits up to 24 hours. Yes continues. No, or silence, ends in the step `record cancellation` |
| `src/reports/steps.ts` | `measureReport()` | Counts orders and lines and saves the size on the run |
| | `checkConfirmation()`, `checkNoAnswer()` | Check that the answer is from the person who asked, and that they are still a member |
| | `saveReport()` | Now also saves the company's currency with the report |
| `src/reports/store.ts` | `noteStep()` | Notes the step, and refuses if the run was cancelled. This is the safety net behind `terminate()` |
| | `noteSize()`, `moveStep()`, `cancelRun()` | Save the size, move past the question after an answer, record a cancel |
| `src/reports/start.ts` | `startReport()` | **New file.** One shared way to start a run, used by both start tools |
| `src/reports/status.ts` | `loadReport()`, `describeRun()`, `progressOf()`, `reportResult()` | **New file.** One shared way to read a run, used by the status tool and the task, so they can't disagree |
| `src/reports/shapes.ts` | `ReportStatusOutput`, `Summary` | **New file.** The shape of the answer, shared with the widget |
| `src/reports/params.ts` | `toYear`, `needsConfirmation()`, `ConfirmationEventSchema` | The new input, when to ask, and the shape of the answer event |
| `src/reports/totals.ts` | `computeTotals()` | Can now add up several years, month by month |

### The widget and the database

| File | What changed |
| --- | --- |
| `widgets/task-status/` (`index.html`, `main.tsx`, `TaskStatus.tsx`) | The new card |
| `src/widgets/resources.ts`, `scripts/build-widgets.ts` | Serve and build the card as `ui://stockroom/task-status.html` |
| `widgets/sales-chart/SalesChart.tsx`, `widgets/shared/theme.css`, `widgets/shared/useStockroomApp.ts` | The monthly chart can be reused with short labels, styles for the bar, and a flag for a cancelled call |
| `db/migrations/0016_report_tasks.sql` | `report_runs.updated_at`, and the outcome `cancelled` |
| `db/migrations/0017_report_confirmation.sql` | `report_runs.to_year` and `report_runs.size` |

## Which account and which database each client uses

| Client | Company | Tier | Neon database | Reached through |
| --- | --- | --- | --- | --- |
| **Claude** | Usama Hussain's company (admin) | Shared | `neondb`, kept apart by row-level security | `HYPERDRIVE` |
| **ChatGPT** | Saqib Ullah's company (admin) | Dedicated | `stockroom_dedicated_1` | `HYPERDRIVE_DEDICATED_1` |
| **MCP Inspector** | Usama Hussain's company, the same as Claude | Shared | `neondb` | `HYPERDRIVE` |

I looked in both databases for both companies. Each company's orders and reports are in its own database only, with **0 rows** in the other. The tools don't know which database they use. The tenant router reads one row in the `tenants` table (only the dedicated company has one) and chooses.

Both reports show the same numbers (124 orders, 707 units, Rs 5,334,580) because both companies were filled with the same demo data. That is not a leak.

## Following one request: the happy path

This is Claude's run `e0857b47…` for 2026. The times are UTC on 24 December 2026, from Cloudflare's step history and from Neon.

| # | What happens | Where it leaves a mark |
| --- | --- | --- |
| 1 | I ask Claude for the 2026 sales report. Claude calls `generate_sales_report` | One `POST /mcp` |
| 2 | The server verifies the token and reads my membership and role | **D1** is only read |
| 3 | The write rate limit is checked | **Durable Object** `UserState`: one timestamp in `write_calls` |
| 4 | The run is written down *before* it starts (19:23:01) | **Neon** `report_runs`: one new row, no step, no outcome |
| 5 | The Workflow instance starts with the same ID (19:23:02) | **Cloudflare**: one new instance |
| 6 | The tool answers. Claude got a `report_id` and the status. A Tasks client gets a task handle | Nothing new |
| 7 | `check access` (0.35 s): am I still a member? | `current_step` changes |
| 8 | `measure report` (0.11 s): 124 orders, 212 lines, from 2026-01-01 to 2026-12-29 | `report_runs.size` |
| 9 | `read orders page 1` (0.12 s): the lines are read from Neon | **Cloudflare** keeps the page as the step's saved result |
| 10 | `compute totals` (0.01 s): only arithmetic | Saved at Cloudflare |
| 11 | `save report` (0.36 s) at 19:23:03 | **Neon** `sales_reports`: one new row, about 1.5 KB of totals, 212 lines and 1 page read, currency PKR. **A task is `completed` here** |
| 12 | `wait for approval`: the run sleeps for 5 min 35 s | Dashboard: Waiting |
| 13 | I say "Approve that report". Claude calls `approve_report` | One more timestamp in the Durable Object, one event to the run |
| 14 | `publish report` (0.65 s) at 19:28:39, after checking again that I'm an admin and a member | `sales_reports.approved_by` and `published_at` are filled, `report_runs.outcome` becomes `published` |
| 15 | The run ends | Dashboard: **Completed** |

While steps 7 to 11 run, the card asks `get_report_status` every 3 seconds. That tool only reads, so it adds no rows and doesn't use up the rate limit.

**The same path for two years** has one stop in the middle. In MCP Inspector, run `9c07bb02…` for 2025 to 2026 counted the orders, then waited 59 seconds for me. The task said `input_required` and the form opened. I ticked the box and submitted, `check confirmation` ran, and the report was read, saved and later published.

## What lands where

| Store | What I saw after the tests | Written by a report? |
| --- | --- | --- |
| **Neon** `report_runs` | One row per run: year, last year, size, current step, outcome, reason, created and updated times | **Yes** |
| **Neon** `sales_reports` | One row per **saved** report. A cancelled run has none | **Yes** |
| **Workflow storage** (inside Cloudflare) | The params and every step's saved result, including the order lines. Kept 3 days after the run ends | **Yes**, by the engine |
| **Durable Object** `UserState` | Only timestamps in `write_calls`, for the rate limit | One timestamp per call to generate, start or approve |
| **D1** | 2 users, 2 companies, 2 memberships, and 3 connected apps: Claude, ChatGPT and MCP Inspector | **No.** It is read on every request. Connecting an app adds a client and a consent row, and renewing a sign-in adds a refresh token row |
| **KV** `TENANT_CACHE` | Empty when I looked | **No.** `get_sales_summary` caches company settings there for 5 minutes, under a name that starts with `org:<orgId>`. The report reads its currency straight from Neon |
| **Queues** | Not used by reports | **No** |

The most interesting row is the cancelled run `2d816c7e…`:

| Field in `report_runs` | Value |
| --- | --- |
| `year`, `to_year` | 2025, 2026 |
| `current_step` | `wait for confirmation` (where it was stopped) |
| `size` | 124 orders, 212 lines |
| `outcome` | `cancelled` |
| `outcome_reason` | "Cancelled: the person who asked for this report cancelled it…" |
| Row in `sales_reports` | None |

## The screenshots: the evidence

### Claude (Usama Hussain's company, shared database)

| Screenshot | What it shows |
| --- | --- |
| [claude.png](claude.png) | "Generate our sales report for 2026." The new TaskStatus card shows the finished report in the chat |
| [claude-sales-summary-pre-approval.png](claude-sales-summary-pre-approval.png) | The same kind of card, scrolled down: "Ready. Waiting for a company admin to approve it." with the **Check again** button |
| [claude-sales-summary-1.png](claude-sales-summary-1.png) and [claude-sales-summary-2.png](claude-sales-summary-2.png) | Claude also called an older tool, `get_sales_summary`, for more detail. Its totals match the report's. These are *not* the new card |
| [claude-sales-summary-3.png](claude-sales-summary-3.png) | Claude's own summary of run `b765ad14…`. It says the report is saved but **not published**, and asks me before approving |
| [claude-report-status.png](claude-report-status.png) | "How is that report going?" Claude uses `get_report_status` ("Check a sales report"). This is the fallback at work |
| [claude-approve-report.png](claude-approve-report.png) | "Approve that report": approved and published, with the same numbers as before |
| [claude-sales-chart.png](claude-sales-chart.png) | The card after approval: "Approved and published on 24 Dec 2026." The numbers are the same as before |
| [claude-two-year-cancel-failed.png](claude-two-year-cancel-failed.png) | One report for 2025 and 2026: the tool **failed** because the form can't be shown, so Claude made one report per year. 2025 has no sales. (Despite the file name, this is about the form, not about cancelling) |

### ChatGPT (Saqib Ullah's company, dedicated database)

| Screenshot | What it shows |
| --- | --- |
| [chatgpt.png](chatgpt.png) | The same card in ChatGPT, in its own colours |
| [chatgpt-progress-bar.png](chatgpt-progress-bar.png) | The **progress bar** caught in the act: "Reading orders: page 1 of 1", 50% |
| [chatgpt-sales-report-status.png](chatgpt-sales-report-status.png) and [chatgpt-monthly-revenue-sales-chart.png](chatgpt-monthly-revenue-sales-chart.png) | ChatGPT's own drawing of the numbers, below the card: generated, awaiting approval |
| [chatgpt-report-details-and-workflow-status.png](chatgpt-report-details-and-workflow-status.png) | Top five lists, the report ID `d0def129…`, current step "Waiting for approval", not published |
| [chatgpt-report-status.png](chatgpt-report-status.png) | "How is that report going?": waiting at `wait for approval`, `published_at` still null |
| [chatgpt-report-approval.png](chatgpt-report-approval.png) | Approved: status Complete, outcome Published, 16:47 UTC |
| [chatgpt-report-publishe.png](chatgpt-report-publishe.png) | The bottom of the card after approval: "Approved and published on 24 Dec 2026." |
| [chatgpt-cancel-tool-not-supported.png](chatgpt-cancel-tool-not-supported.png) | "cancel the report": ChatGPT finds no cancel action among the tools |
| [chatgpt-form-confirmation-failed.png](chatgpt-form-confirmation-failed.png) | The two-year report: the form can't be shown, so ChatGPT added up sales summaries itself, and says clearly that this is **not** a saved or published report |
| [chatgpt-import-status-working.png](chatgpt-import-status-working.png) | I asked for the **import** status of `e4efc8b0…`. That ID is really a **report** made by Claude's company. The answer is "Import not found", which gives nothing away. It proves that `get_import_status` still answers. It doesn't test a successful import |

### MCP Inspector (Usama Hussain's company)

| Screenshot | What it shows |
| --- | --- |
| [mcp-inspector-tasks-2.png](mcp-inspector-tasks-2.png) | A real task at the very start: **WORKING**, "Starting", with a **Cancel Task** button. The server suggests asking again every 5,000 ms |
| [mcp-inspector-tasks-1.png](mcp-inspector-tasks-1.png) | A **COMPLETED** task after 14 seconds, with the report as its result. The Workflow itself is still waiting for approval |
| [mcp-inspector-form-1.png](mcp-inspector-form-1.png) | **INPUT REQUIRED**: the form for 2025 to 2026, "124 orders (212 order lines), from 2026-01-01 to 2026-12-29. Go ahead?" |
| [mcp-inspector-task-cancelled.png](mcp-inspector-task-cancelled.png) | Task `7d6def85…` is **CANCELLED** because I said no in the form: "chose not to go ahead. Nothing was saved." |

### Cloudflare dashboard

| Screenshot | What it shows |
| --- | --- |
| [workflow-completed-cloudflare.png](workflow-completed-cloudflare.png) | The same `7d6def85…`, but here it says **Completed**, after 40 s |
| [cloudflare-terminated.png](cloudflare-terminated.png) | Run `2d816c7e…` says **Terminated**, after 21 s. The counters show 7 complete, 5 waiting, 1 terminated and 0 errored |

## Why I needed MCP Inspector

Claude and ChatGPT showed that the report works, but neither showed me a task. I couldn't tell whether my task code worked or was simply never used. MCP Inspector is a developer's client that speaks the protocol directly and shows every task.

| Tested in Inspector | Result |
| --- | --- |
| One year gives a task that goes from working to completed | Works |
| Two years moves the task to `input_required` and shows the form | Works |
| Saying **yes** | The report is made and saved |
| Saying **no** in the form | Task cancelled, Workflow **Completed** |
| Pressing **Cancel Task** | Workflow **Terminated** |

**The gotcha:** at first the Inspector showed no tasks either, and refused two years with "this client can't show the form". It was connected in its default **Legacy** protocol mode, which has no Tasks. I changed **Server Settings → Options → Protocol Era** to **Modern**, reconnected, and the tasks appeared. The server hadn't changed. Only what the client *said it could do* had.

## Completed or Terminated? Both can mean "cancelled"

This confused me. I cancelled twice, and the dashboard gave two different words.

![Terminated run](cloudflare-terminated.png)

![Completed run](workflow-completed-cloudflare.png)

| | I said **no in the form** (`7d6def85…`) | I pressed **Cancel Task** (`2d816c7e…`) |
| --- | --- | --- |
| Message sent | `tasks/update` | `tasks/cancel` |
| What the run did | Woke up, read my "no", ran `check confirmation` and `record cancellation`, and finished | Nothing. It was stopped from outside while asleep |
| Cloudflare says | **Completed** | **Terminated** |
| Task status | `cancelled` | `cancelled` |
| Neon outcome | `cancelled`, "chose not to go ahead" | `cancelled`, "cancelled it" |
| Report saved | No | No |

Cloudflare's word answers "did the code reach its end?". It doesn't answer "did the user get a report?". A waiter who hears "no, thanks" and walks away has finished the job properly. That is Completed. Pulling the plug is Terminated. For the business answer, read `outcome` in Neon.

The order also shows in the times. Neon recorded the cancel at 19:17:54.3 and Cloudflare ended the run at 19:17:55.6. **Neon first, then the engine**, exactly as designed.

## Why Claude and ChatGPT could not cancel

![ChatGPT finds no cancel action](chatgpt-cancel-tool-not-supported.png)

When I asked ChatGPT, it answered "I couldn't find a report-cancellation action in the connected Stockroom Step 14 tools". Claude said the same in its own words: Stockroom gives it no way to cancel, and it only stopped its own waiting (I have no screenshot of that reply). **Both were telling the truth.** There are three reasons:

1. **Cancel is not a tool.** `tasks/cancel` is a message sent by the client *app*, usually from a button like the Inspector's **Cancel Task**. The model can only call tools, so it can't send it.
2. **Neither app used Tasks.** My server sends a task to every client that declares support. Both apps got the fallback answer, so there was no task and no button.
3. **It was already too late.** A one-year report is saved in about 2 to 10 seconds. After that the task is complete, and even a proper `tasks/cancel` changes nothing.

The two-year report failed for a similar reason: the form needs a client with Tasks **and** forms. See [claude-two-year-cancel-failed.png](claude-two-year-cancel-failed.png) and [chatgpt-form-confirmation-failed.png](chatgpt-form-confirmation-failed.png). The server says so before it starts anything, so no rows are created.

**Client support status, checked 25 December 2026** in the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix):

| Client | Tasks in the matrix | What I saw |
| --- | --- | --- |
| claude.ai and Claude Desktop | Blank | No task, fallback used |
| ChatGPT | Blank | No task, fallback used |
| MCP Inspector 2.20.0 | Blank | **Tasks work** in Modern mode |

The matrix is kept by the community and a blank cell isn't proof: the Inspector's cell is blank too, yet tasks work there. So I trust what I saw more than the table. When Claude or ChatGPT adds Tasks, my server should need no change.

**Why there is no `cancel_report` tool.** The step asks for cancellation through Tasks, and that is built and tested. A normal `cancel_report` tool would be an extra for clients without Tasks. It would help only in the few seconds before a report is saved. It is a fair improvement, listed below.

## Design decisions and tradeoffs

| Decision | Why | The price, or what happens if I'm wrong |
| --- | --- | --- |
| **One ID** for task, report and Workflow run | Nothing to match up, and no extra task table | A task can only ever be a report run. Other jobs would need their own store |
| The task **completes when the report is saved**, not when approved | The person asked for numbers, and they are ready. Approval is someone else's decision and may take days | A finished task may never change, so its message says "waiting for approval" for ever. `get_report_status` has the latest |
| **Neon decides** who owns a run and how it ended | Cloudflare doesn't know companies, and forgets a run 3 days after it ends | If Neon is down, tasks can't be read at all |
| **Neon first, `terminate()` second** | If the terminate call fails, the next step sees "cancelled" and stops by itself | For a moment Neon says cancelled while the engine is still running |
| **Fallback answer** instead of "Tasks required" | The report works in every client | Two ways to follow a report, so more to test |
| Refuse several years **before** starting when the form can't be shown | A run that waits for a form nobody can see would sleep for 24 hours | Claude and ChatGPT must do one year at a time |
| The confirmation wait is in the **Workflow**, not in the tool call | It can last 24 hours and survive a redeploy | One more wait and one more event to understand |
| The widget asks **`get_report_status`** | MCP Apps doesn't pass a task's progress to a card | Some extra read-only requests |
| Say `failed` only when the engine really says so | `failed` is final. A short network problem shouldn't kill a healthy task | During a problem the client keeps seeing "working" |

### Why not a queue?

A queue is good at many small, independent jobs in any order, like the import rows in step 12. A report is **one** job with ordered steps, saved progress, two possible waits for a person, and one status to ask about. A queue has none of that: it can't sleep until I tick a box, and a message in it has no "terminate". The queues still exist in step 14, but only for `bulk_import_orders`.

### How it reads and stores data

A report imports nothing from outside. It reads order lines that are already in Neon, up to 1,000 per page and 200 pages at most. Each page is kept by the Workflow engine as a checkpoint, so a crash never means reading it again. Only the small totals are written back to Neon. The orders themselves are never changed.

## What happens when something goes wrong

These come from the code and the tests. I didn't break live services to see them.

| If… | The user sees | Neon | Workflow | Other |
| --- | --- | --- | --- | --- |
| **Neon** is down at the start | A database error | No row | Not started | The Durable Object has counted the call |
| **Neon** drops during a step | Still "working" | That step's changes roll back | The step is retried 5 times (10 s, 20 s, 40 s…). Finished pages aren't read again. After that: **Errored**, task `failed` | |
| **Neon** is down during `tasks/get` or cancel | "Try again in a moment" | Nothing changes | Keeps going | |
| The **Durable Object** can't be reached | "The rate-limit check couldn't run just now, so nothing was done" | No row | Not started | A limit that switches off when broken isn't a limit |
| More than **20 write calls** in a minute | "Rate limit reached", with the seconds to wait | No row | Not started | |
| **D1** is down | No request works, because the server can't check who I am | Nothing | A running report retries its member checks | |
| **KV** is down | The report still works | Normal | Normal | KV isn't used here |
| The **Workflow** can't start | "The report couldn't be started just now" | A row with no run behind it. Its status later says it can't be found | None | |
| The task handle can't be read after the start | An error, although the report runs | Normal | Normal | `get_report_status` without an ID finds the newest report |
| `terminate()` fails | The task still says cancelled | `cancelled` | The next step refuses and nothing is saved | |
| Cancel and save happen **together** | One clear winner | The row lock lets one go first. Never both | Terminated, or waiting for approval | |
| Cancel comes **after** the save | The task stays completed | Nothing changes | Still waiting for approval | |
| Nobody answers the form for 24 hours | Cancelled, with the reason | `cancelled` | Completed | |
| The person is **removed from the company** while the form waits | Their token is refused (403) | `refused`, nothing saved | Stops at its check. The task counts as cancelled | |
| Nobody approves in 7 days | "Expired" | The totals stay, unpublished | Completed | |
| Someone uses **another company's task ID** | "Task not found", the same as a made-up ID | Nothing | The run isn't touched | |
| The year is in the future, or the years are backwards | A clear tool error | No row | Not started | |
| The Worker is redeployed in the middle | Nothing | Nothing is lost | Continues from the last saved step | |

## The Cloudflare dashboard, and the Trigger button

The page is **Workflows → learn-mcp-step-14-sales-report → Instances** ([cloudflare-terminated.png](cloudflare-terminated.png)).

| On the page | Meaning |
| --- | --- |
| Counters (Complete, Waiting, Terminated…) | How many runs are in each state |
| **Waiting** | Asleep: waiting for approval or for the size question. It uses no CPU |
| The ID in each row | The same as the `report_id` and the task ID |
| The drawing on the right | Cloudflare's picture of my code's steps |
| **Trigger** | Starts a run by hand |

**Why Trigger doesn't work here, and shouldn't.** A real report starts in the tool, which knows who is asking from the verified token, and writes the row in Neon first. The button knows none of that. With no input, the run ends at once as **Errored**: "This report run was started with params it can't use." Even if I typed input in the right shape, the first step would look for the run in Neon, find nothing and refuse. If the button worked, anyone with dashboard access could make a report for any company by typing its ID. I saw this error in step 13. I didn't press it in step 14, which is why Errored is 0.

## Gotchas

1. **A task needs a client that asks for it.** The server can be perfect and you still see nothing. Look at what the client declares first.
2. **Inspector starts in Legacy mode.** Switch it to Modern for Tasks.
3. **A cancelled task may be "Completed" in Cloudflare.** See the section above.
4. **There are different "cancels".** *Cancel* or *Decline* inside the form means no. *Cancel Task* stops the run.
5. **A completed task isn't a finished Workflow.** In [mcp-inspector-tasks-1.png](mcp-inspector-tasks-1.png) the task is completed while the run waits for approval.
6. **50% isn't half the time.** It means 2 of 4 steps are done (access, count, page 1, then total and save). With one page of orders it jumps quickly. More pages would make it smoother.
7. **The SDK's idea of "who owns a task" didn't fit.** Its default uses the app's ID and a token field my tokens don't have, so everyone using the same app would count as one person. I set the owner to company plus user.
8. **The rate limit is per person, not per app.** Claude and the Inspector sign in as the same user, so they share the same 20 calls a minute.
9. **Two calls make two reports.** Asking again for the same year starts a new run.
10. **Restarting an old run from the dashboard isn't the way to get a new report.** It keeps its old ID and its recorded outcome. Ask for a new one.

## Observations and abnormalities

1. **Some runs were about six times slower.** Steps that use the database took about 0.1 to 0.8 seconds in Claude's runs, but around 2 to 2.7 seconds in ChatGPT's and the Inspector's. The dedicated database isn't the reason, because the Inspector uses the shared one. My guess is where in the world each run was placed compared with the database. I haven't proved it.
2. **ChatGPT's bar was behind.** The card still said 50% when ChatGPT had finished its answer after 21 seconds, although the report was saved about 10 seconds after it started. The card asks every 3 seconds and pauses while hidden, which may explain it. The report itself wasn't affected.
3. **The new chart is easier to read.** The older chart's month names run into each other ([claude-sales-summary-1.png](claude-sales-summary-1.png)). The new card uses "Jan, Feb, Mar" ([claude.png](claude.png)). I didn't change the old one.
4. **The models did sensible things when blocked.** Claude made two separate reports. ChatGPT added up summaries and said openly that it wasn't a formal report.

## Step 13 compared with step 14

| | Step 13 (Workflows) | Step 14 (Tasks) |
| --- | --- | --- |
| Main idea | Make the job **survive** | Make the job **visible and controllable** in a standard way |
| Who follows it | The model, by calling `get_report_status` | The client app, with `tasks/get`. The old way still works |
| Handle | Our own `report_id` | The same ID, now also a standard task ID |
| Cancel | Not possible | `tasks/cancel` terminates the run |
| Questions to the user | Only the admin's approval | Also the size confirmation, inside the task |
| Years | One | One or several |
| What the user sees | Text | A live card with progress, then a chart |
| Steps in a one-year run | 6 | 7 (`measure report` is new) |
| Outcomes | Published, refused, expired | Also **cancelled** |
| Currency | Not in the report | Saved with the report |
| Workflow engine, retries, approval | Built here | Reused |

**The Durable Object, step by step**

| Step | What the `UserState` Durable Object does |
| --- | --- |
| 11 | The star: draft orders, their expiry and the rate limit |
| 12 | Only the rate limit, one timestamp per import call |
| 13 | Only the rate limit, for `start_sales_report` and `approve_report` |
| 14 | Exactly the same code as step 13. The rate limit now also covers `generate_sales_report` |

Why not keep the task in a Durable Object? Because its state already exists: the run's facts are in Neon and its progress is in the Workflow. A third copy could disagree with the other two. Note also that `tasks/get`, `tasks/update` and `tasks/cancel` aren't tools, so they don't count against the write limit.

**How the steps fit together:** step 4 says who I am, step 7 picks the database, step 9 made cards possible, step 11 limits the calls, step 12 does many small jobs, step 13 does one long job, and step 14 gives that long job a standard face.

## Things that don't do much yet

- **Admin approval.** It records who approved and when, and changes the word to "published". Nobody gains or loses access. The numbers are visible from the moment the report is saved, as [claude-sales-chart.png](claude-sales-chart.png) and [claude-sales-summary-pre-approval.png](claude-sales-summary-pre-approval.png) show: only the last line and the **Check again** button differ.
- **Approving your own report.** In both companies I'm the admin and the requester, so I approved my own work. The server allows it. It isn't a real second check.
- **`start_sales_report`.** `generate_sales_report` does the same and more, even without Tasks. The old tool stays because the step asks for a fallback.
- **The task's progress and cancel in Claude and ChatGPT.** Built and tested, but unused until those apps support Tasks.

## Better options I'd suggest (not built)

1. **A `cancel_report` tool** for clients without Tasks, using the same `cancelRun` and `terminate`.
2. **Make "published" mean something:** for example, only published reports are visible to the rest of the company.
3. **A second person for approval:** refuse it when the approver is the requester.
4. **A list of reports waiting for approval**, so runs aren't forgotten.
5. **Ask by size, not only by years.** Two empty years need a confirmation today, but one year with 190,000 lines doesn't.
6. **Save subtotals per page** instead of order lines, so less customer data sits in the Workflow's storage.
7. **Demo orders in 2025, and none in the future**, so a two-year report shows something real.

## Tenant isolation

- No tool or task method takes a company or user ID. Both come from the verified token.
- A task is found only for the same user in the same company. Tests try another company's task ID, and the same person signed in to another company, on get, update and cancel. All get "Task not found", and the run goes on untouched.
- The answer to the form carries the company and user, and the Workflow checks them again when it wakes up.
- Membership is read again from D1 right before saving and publishing.

## Tests

The type check passes. In my last full run, **587 tests passed**. The new ones:

| File | What it proves |
| --- | --- |
| `test/reports/report-tasks.test.ts` | The server offers Tasks. The task comes back at once and later holds the report. A finished task never changes. Progress never says 100% before the save. An engine that can't be reached doesn't mean `failed` |
| `test/reports/report-confirmation.test.ts` | The form, yes, no and silence. A person removed while the task waits. Another company's task ID refused. Cancelling **terminates** the Workflow run, also while it reads orders, and saves nothing. A cancel after the save is too late |
| Widget, rate-limit and cross-tenant tests | The new card is served, and the new tool is limited and attacked like the others |

## Submission checklist status

- [x] All code for this step is in `step-14-tasks/`
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works
- [x] Tenant isolation: another company's task ID is refused by get and cancel (tests)
- [x] Authority at run time: a user removed while the task waits in `input_required` gets a cancelled task (test)
- [x] Works in Claude (`claude.png`) and ChatGPT (`chatgpt.png`), with their Tasks support status recorded above
- [x] Screenshots and notes committed and pushed
- [x] Reflection written, below
- [x] Tag `step-14-done` created and pushed
- [ ] Form updated

## Practice

1 B, 2 D, 3 A, 4 B, 5 C, 6 A, 7 A, 8 C, 9 D, 10 A, 11 D, 12 C, 13 C, 14 B, 15 B (14/15 correct. got `Q6` wrong)

## Reflection

- _What I learned_: I learned about the automated tasks and how they replace the repeated polling or tool calling. I also learned about the support matrix and how MCP Inspector supports tasks while ChatGPT and Claude do not yet allow tasks. 
- _What was hard, and how I got past it_: There weren't too many hard parts because most of it was based on the previous concepts which I have grasped well. 
- _What I will learn next on my own_: Next I will learn more about the support matrix, further optimizations in tasks and delve more into how tasks and multiple connector copies are interconnected (because that was one Question I missed) and then I will move on to step 15.
