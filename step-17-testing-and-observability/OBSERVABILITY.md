# When something breaks, look here

Server: `learn-mcp-step-17`. Everything below is in the Cloudflare dashboard, under **Workers & Pages**, **Observability**.

There are four places to look, and each answers a different question.

| Place | The question it answers |
| --- | --- |
| **Metrics** (the Worker's Metrics tab) | Is something wrong at all? Errors, requests and time for the whole server |
| **Logs** | Which calls went wrong, for whom, and what kind of error was it? |
| **Traces** | Where did one slow or failed call spend its time? |
| **The audit log** (table `audit_log`, in the company's database) | Who did what? It is kept for good. See [SECURITY.md](SECURITY.md), risk 8 |

Logs and traces are kept for 7 days.

## Start here

1. **Find the call.** In Logs, filter on `event = tool_call`, then on `userId`, `orgId` or `tool`, around the time the person gives you.
2. **Read `result` and `errorType`.** The next table says what each one means.
3. **Copy its `requestId`**, and filter on that alone. You now see everything that call led to, including the queue and the report run, which happen later in other requests.
4. **If it was slow**, open the call's trace and find the longest bar.

If there is no `tool_call` line, the request never reached a tool. See [No tool call at all](#no-tool-call-at-all).

## The tool call line

Every tool call writes one line, whether it worked or not:

```json
{
  "event": "tool_call",
  "tool": "start_sales_report",
  "userId": "HV8J9...",
  "orgId": "BoNRt...",
  "app": "rHUcw...",
  "requestId": "c55b3b4f-c389-4bec-8b10-1728faf9744f",
  "durationMs": 412,
  "result": "failed",
  "errorType": "workflow"
}
```

It never holds the arguments, the answer, a name, an email or a token. `userId` is an ID: to find the person, look it up in the `user` table of the sign-in database.

`result` is `ok`, `asked` (waiting for the person to confirm), `refused`, `denied`, `rate_limited` or `failed`. **Only `failed` means that our server broke**, and only `failed` is written at error level. The others are the server doing its job, so don't alert on them.

| `errorType` | What happened | What to do |
| --- | --- | --- |
| `invalid_arguments` | The model sent arguments the tool doesn't take | Many for one tool: its description or schema is unclear. Run `npm run evals` |
| `unknown_tool` | The model asked for a tool we don't have | The app may hold an old list of tools. Reconnect it |
| `missing_scope` | The person hasn't allowed this app to do that | They reconnect and allow it |
| `not_allowed` | The person's role doesn't allow it | Nothing, or an admin changes the role |
| `rate_limited` | Too many calls in a minute | Many for one person: look for an app that repeats itself |
| `rule_broken` | A business rule, such as an unknown customer or an empty draft | Usually nothing |
| `database` | Neon or Hyperdrive didn't answer, or a query failed | Find the `database_error` line. Check the Neon and Hyperdrive dashboards |
| `directory` | The sign-in database (D1) didn't answer | Find the `directory_error` line. Check D1's metrics |
| `user_state` | The user's Durable Object didn't answer (draft, limits, confirmations) | Find `user_state_error`, `rate_limit_unavailable` or `confirmation_unavailable` |
| `embeddings` | Workers AI didn't answer, or stored passages came from another model | Find `embeddings_error`. No such line: run the embed script again |
| `queue` | An import couldn't be put on the queue | Find `import_queue_failed`. Nothing was saved, so it is safe to try again |
| `workflow` | A report couldn't be started or approved | Find `report_start_failed` or `report_approval_failed` |
| `unexpected` | The tool crashed. This is a bug | Find `tool_threw` or `tool_call_failed`, which hold the error with secrets removed |

## By symptom

### A call is slow

Open its trace. These are the spans we add. Cloudflare adds its own for the request, D1, KV, Durable Objects and outgoing requests.

| Span | What it covers |
| --- | --- |
| `tool.call` | One tool call. Everything else in the call sits under it |
| `db.transaction` | One Postgres transaction, from connecting to closing |
| `db.work` | Only our queries, inside `db.transaction` |
| `queue.send` | Putting messages on a queue |
| `queue.message` | Handling one message, with its try (`stockroom.attempt`) and `stockroom.outcome` |
| `workflow.start`, `workflow.status`, `workflow.send_event`, `workflow.cancel` | A call from a tool to the report Workflow |
| `workflow.step` | The work of one step of a report run |

- **`db.transaction` is long but `db.work` is short:** the connection was slow. After a quiet time, this is usually Neon waking up.
- **`db.work` is long:** a query is slow. The call's `stockroom.tool` says which tool to look at.
- **Several `db.transaction` bars in a row:** the tool goes to the database more often than it needs to.

A failed span has `error.type`: an error code such as `23505`, or a class name. Never the message, because a Postgres message can repeat a row's values. The message, made safe, is in the log.

### An import is stuck or has failed lines

1. Find `import_queued` and copy its `requestId`.
2. Filter on that `requestId`. Each batch writes `import message saved`, `import message dropped` `import message refused` (the person lost the right to import) or `import message will retry`, under the field `step`.
3. After 3 retries, a batch goes to the dead-letter queue and its lines are marked as failed (`dead import message saved`).
4. **`dead import message will retry` is the worst one.** If those tries run out too, the import stays "running" for good.

### A report never finishes

1. Find `report_started` and copy its `reportId`.
2. In the dashboard, open **Workflows**, the report Workflow, and the run with that ID. It shows each step, its tries and its error.
3. **"Waiting" is not a fault.** The run waits up to 7 days for an admin's approval, and a report over more than a year first waits for the person to confirm.
4. A `report_ended` line gives the outcome. A run with an error and no such line failed every try.

### An event never arrived

Filter on the `requestId` of the call that caused it, then read the field `step`:

- `event delivered`: we sent it, and the receiver accepted it. Look at the receiver.
- `event refused`: the receiver answered with an error that a retry won't fix. `reason` says which.
- `event skipped`: `reason` says why, such as "the subscriber is no longer an admin".
- `event message gave up`: the receiver was down for about 13 minutes. The event is still saved, so `list_recent_events` shows it.
- Nothing at all: `event_publish_not_queued` means the message was lost. The hourly job sends it later.

### No tool call at all

Look at the request itself in Logs, by its status:

| Status | Meaning |
| --- | --- |
| 401 | No token, or an old one. The person connects again |
| 403 | They left the company (an `audit` line says `denied`), or the app needs more access |
| 429 | More than 120 requests a minute (`rate_limited`, with `kind` `request`) |
| 503 | The company's database couldn't be looked up (`tenant route lookup`), or the rate-limit check failed |

## What to alert on

- `tool_call` with `result = failed`
- `audit_not_saved`: the log line is then the only record of that action
- `event message gave up`
- `dead import message will retry`

No alert is set up yet. This is only the list.

## Asking from the command line

Claude runs these, and you approve them. Live, while you try something:

```bash
npx cf observability tail --worker learn-mcp-step-17
```

Every failed call since a given time. The two times are in milliseconds:

```bash
npx cf o11y telemetry query --view events --query-id adhoc --limit 20 \
  --timeframe-from <from> --timeframe-to <to> \
  --parameters-filters '[{"key":"$metadata.service","operation":"eq","type":"string","value":"learn-mcp-step-17"},{"key":"event","operation":"eq","type":"string","value":"tool_call"},{"key":"result","operation":"eq","type":"string","value":"failed"}]'
```

## Good to know

- **There are two request IDs.** `requestId` is ours, and it follows the work into the queue and the Workflow. `$metadata.requestId` is Cloudflare's, and it covers one request only. A few of our lines have no `requestId`, such as `database_error`. To find those, open the call and look at the other lines of the same request.
- **One tool call can have several traces.** A queue message and a report run each start their own. Search spans for `stockroom.request_id` to find them all.
- **Time stands still while the code only computes.** Cloudflare's clock moves only when the server waits for something, so a span of 0 ms isn't a mistake.
- **Traces are still in beta at Cloudflare**, so its own span names may change. Ours won't.
- **Addresses in logs lose everything after the `?`** (`redactQueryString`), because the sign-in pages carry sign-in values there and Cloudflare hides only the ones it recognises. The rest of the address stays: the trace of a delivered event shows the receiver's address, so a receiver must not put a secret in the path.
- **Cloudflare's own request log can hold the caller's IP address.** We don't write it, but it is there.
- **Every request is kept.** The Free plan takes in 0.5 GB a day, shared by all your Workers, and then stops until midnight UTC. If you get near that, lower `headSamplingRate` for `traces` first, in `cloudflare.config.ts`.

Docs: [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), [traces](https://developers.cloudflare.com/workers/observability/traces/), [custom spans](https://developers.cloudflare.com/workers/observability/traces/custom-spans/), [metrics](https://developers.cloudflare.com/workers/observability/metrics-and-analytics/), [prices](https://developers.cloudflare.com/observability/pricing/).
