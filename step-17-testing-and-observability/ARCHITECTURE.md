# Architecture: the server's boundaries

Claude writes most of this server's code, and nobody reads every line of it. These five rules are what I control instead. I decided each one on 27 December 2026.

`scripts/check-architecture.sh` searches the code for anything that breaks a rule and names the rule, the file and the line:

```bash
bash scripts/check-architecture.sh
```

On Windows, run it in Git Bash. In PowerShell, `bash` can mean another program.

## The map: what is where, and who talks to whom

### The repo as a tree

```
step-17-testing-and-observability/
├── src/                        THE SERVER (this is what runs on Cloudflare)
│   ├── index.ts                the front door: requests, queue messages, the hourly job
│   ├── server.ts               puts tools, widgets, skill, tasks and events on one MCP server
│   ├── auth/                   sign-in, and what each app is allowed to do
│   ├── tenant/                 which company, which user, which role, which database
│   ├── tools/                  the 27 tools. Each one is thin and calls the folders below
│   ├── sales/                  orders and sales figures
│   ├── imports/                many orders at once, through a queue
│   ├── reports/                the report Workflow, and Tasks
│   ├── events/                 "an order was created", and who wants to know
│   ├── retrieval/              search the sales policies by meaning
│   ├── settings/  playbook/    each company's own settings and rules
│   ├── skills/                 the monthly review skill
│   ├── confirm/                "are you sure?", with a sealed answer
│   ├── state/                  the Durable Object: drafts, limits, used answers
│   ├── db/                     the only way to Neon: router, transactions, timers
│   ├── audit/                  who did what, and one log line for each call
│   ├── answers/                error answers, and the "this is only data" notice
│   ├── widgets/                hands the built widgets to the app
│   └── spans.ts  safe-log.ts  text.ts  inputs.ts      small shared helpers
├── widgets/                    THE SCREENS (React, they run in the user's browser)
├── db/migrations/              the tables in Neon
├── migrations/                 the sign-in tables in D1
├── policies/                   sample sales policies, one folder for each company
├── test/                       THE PROOF: unit and integration tests
├── evals/                      THE PROOF: does the AI choose the right tool?
├── verification/               THE PROOF: are the numbers true?
├── scripts/                    things I run by hand, and this architecture check
└── cloudflare.config.ts        which databases, queues and Workflow the server gets
```

The CI file is outside this folder, in `.github/workflows/step-17-ci.yml`, because GitHub looks only there.

### How the modules work together

An arrow means "uses". It shows the main paths, not every import.

```
            Claude                    ChatGPT
               └───────────┬─────────────┘
                           ▼
                     src/index.ts
                           │
       ┌───────────────────┼─────────────────────┐
       ▼                   ▼                     ▼
     auth/              tenant/               state/
  is the token       which company,        too many calls?
     good?           role, database?
       └───────────────────┼─────────────────────┘
                           ▼
                     src/server.ts ──► widgets/, skills/, reports/ (tasks), events/
                           │
                        audit/            wraps every tool call: a log line, a timer, a record
                           ▼
                        tools/
                           │
       ├── ask, look up ──────► sales/   settings/   playbook/   retrieval/ ──► Workers AI
       ├── change something ──► confirm/ ──► state/ (each yes works once)
       ├── a draft ───────────► state/ ───────────────────────────────────────► Durable Object
       ├── many orders ───────► imports/ ─────────────────────────────────────► Queue
       ├── a long report ─────► reports/ ─────────────────────────────────────► Workflow
       └── tell others ───────► events/ ──────────────────────────────────────► Queue
                           │
                           ▼
            db/for-tenant.ts     the door to business data
                           ▼
            db/router.ts         which database? shared, or the company's own
                           ▼
            db/traced.ts ──► db/tenant.ts     starts a timer, then a transaction for ONE company
                           ▼
            Hyperdrive ──► Neon
```

Background work comes back in through the same front door, and uses the same way to the data:

```
Queue message ──► index.ts ──► imports/ or events/ ──► is this person still a member? ──► db/ ──► Neon
Workflow step ──► reports/workflow.ts ───────────────► is this person still a member? ──► db/ ──► Neon
Every hour ─────► index.ts ──► events/ ──► finds events that nobody sent yet ───────────► Queue
```

### Which outside service each part uses

| Service | What it keeps or does | The code that touches it |
| --- | --- | --- |
| Neon | Orders, customers, policies, reports, the audit record | `src/db/` |
| D1 | Users, companies, roles, sign-ins | `src/auth/` and `src/tenant/`. Background work and a few tools also ask it who is still a member |
| KV | Short-lived copies of settings and rules | `src/settings/settings.ts`, `src/playbook/store.ts` |
| Durable Object | One private notebook for each user of each company | `src/state/` |
| Queues | Work to do later | `src/imports/`, `src/events/`, `src/tools/bulk-import-orders.ts` |
| Workflow | Reports with several steps | `src/reports/` |
| Workers AI | Turns a question into numbers, for the search | `src/retrieval/worker-embedder.ts` |

The five rules below keep this map true.

## Who may change this

- An agent may propose a change to a rule. Only I decide it.
- A rule and the code it governs never change in the same commit.
- The lists of allowed files in the script are part of the rules. Adding a file to a list switches a rule off for that file.

## Rule 1: only the tenant module opens a transaction or sets the company

`src/db/tenant.ts` is the only file that starts or ends a transaction, calls `set_config`, or names the setting that says which company's rows may be seen.

- **Why:** row-level security trusts that setting. If any other file could change it, that file could read another company's data.
- **One exception:** `src/db/migrations.ts` opens transactions to change tables. It never sets a company, and the live server never uses it (rule 4).
- **Who may ask for a transaction:** `for-tenant.ts` (every tool goes through it), `tier.ts`, `audit.ts`, `traced.ts` and the seed script. Everything else uses `forTenant` or `forService`.
- Savepoints inside a transaction that is already open are allowed. The order import uses them.

## Rule 2: tenant names, and the stores they open

- Only `src/tenant/names.ts` builds a KV key or a Durable Object name (`org:<company>:...`).
- Only `src/state/user-state-stub.ts` opens a Durable Object.
- Only `src/settings/settings.ts` and `src/playbook/store.ts` open the KV cache, to read or to write.
- **Why:** one wrong name opens another company's data. A search can't recognise every badly built name, but it can recognise a new file that opens a store.

## Rule 3: secrets and env

| Secret | The only file that reads it |
| --- | --- |
| `BETTER_AUTH_SECRET` | `src/auth/auth.ts` |
| `CONFIRMATION_KEY` | `src/confirm/confirm.ts` |
| The database addresses, which hold a password | `src/db/router.ts` |

- Every other name in `env` has its own list of files too. The full list is in the script. A new name, or a new file reading an old one, fails until I add it.
- `env` is never passed on whole, renamed, unpacked, or searched by a name built while running. `process.env` is never used.
- **Exceptions**, each allowed as one exact line:
  - `src/index.ts` receives `env` from Cloudflare and hands it to Cloudflare's own handler.
  - `src/state/user-state.ts` must hand `env` to Cloudflare's Durable Object class.
  - `src/db/router.ts` looks up a company's own database by name.
  - `src/retrieval/worker-embedder.ts` reads one setting that exists only in tests.
- **Why:** code that never receives a secret can't leak it.

## Rule 4: which folders may import which

| What | Rule |
| --- | --- |
| The database driver (`pg`) | Only `src/db/client.ts` imports it. No tool, resource or widget does |
| Widgets | They run in the user's browser, so from the server they import only `shapes.ts` files and `src/text.ts` |
| Migration and seed code | No server file imports it. Only scripts and tests do |
| `src/index.ts` and `src/server.ts` | They start everything, so nothing imports them. Only `index.ts` starts `server.ts` |
| `src/tools/` | Only `src/server.ts` imports a tool. Helpers that other folders share are in `src/answers/` |

## Rule 5: no tool input takes a company or a user

The company and the user come only from the verified token. No tool input has a field such as `orgId` or `userId`.

- An **answer** may have one. `list_company_members` returns each member's `userId`.
- **Two checks:** the script searches the code, and `test/tenancy/tenant-context.test.ts` asks the server for its real tool list and looks at every input field, however deep.

## What the check can't see

It reads text and doesn't run the code. It misses a name built from pieces, a secret that an allowed file hands on, and the right store opened for the wrong company. The tests between companies cover the last one. The full list is at the top of the script.
