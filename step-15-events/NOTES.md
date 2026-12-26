# Step 15 notes: Events (telling clients when something happens)

**Live MCP URL:** https://learn-mcp-step-15.usamahussain2.workers.dev/mcp

> 🏬 **Stockroom's ask:** Stockroom's managers want to hear when a new order comes in, or when a month reaches its sales target, instead of asking again and again.

## The story in one paragraph

Until step 14, my server only spoke when it was spoken to. A manager who wanted to know about new orders had to keep asking. In this step the server learned to **announce** things. When an order is saved, the server writes a small note, an **event**, in the same database transaction as the order. A queue then carries the news to whoever subscribed. A client can hear it in two ways: it can ask every minute (**poll**), or leave an address and be called (**webhook**). For clients that can do neither, there is a normal tool, `list_recent_events`. I tested all three. Claude and ChatGPT used the tools, and MCP Inspector received real events by poll and by webhook. My best piece of evidence is one order whose event arrived both ways with the same ID, 48 seconds apart.

## What I added, at a glance

| Added | What it is | Why it's here |
| --- | --- | --- |
| Event `order.created` | "A new order was saved" | Managers hear about new orders |
| Event `sales.threshold_reached` | "This month reached its target" | Managers hear about the target once, at the moment it is reached |
| MCP Events extension | Answers `events/list`, `events/poll`, `events/subscribe` and `events/unsubscribe` | The standard way for a client to find and receive events |
| `list_recent_events` tool | Read-only: "what's new?" | The fallback for clients without Events |
| Neon table `event_outbox` (migration `0018_event_outbox.sql`) | One row per event | An order and its event are saved together, or not at all |
| Neon table `sales_targets_reached` (same migration) | One row per month and target reached | The target is announced only once |
| Queue `learn-mcp-step-15-events` | Carries "publish" and "deliver" messages | Sending happens after the order, so nobody waits for it |
| Dead-letter queue `learn-mcp-step-15-events-dlq` | Where a message goes after its last failed try | A failure is logged, not lost silently |
| Hourly job (cron `17 * * * *`) | Looks at every company's outbox again | Finds events whose queue message was lost |
| Two tables in the `UserState` Durable Object | `event_subscriptions` and `event_deliveries` | Remember who subscribed and what was already sent |
| Webhook address checks | Run before every send | Stop my server from being sent to a private address |
| New tests | `test/events/`, plus new cross-tenant cases | Proof for the failures I can't easily cause by hand |

**Technology new in this step:** the MCP Events extension, webhooks (signed with the Standard Webhooks method), the transactional outbox pattern, Cloudflare Cron Triggers, and DNS lookups over HTTPS. Queues (step 12), Durable Objects (step 11), Neon, D1, KV and Tasks were already there.

## Events in plain words

| Word | What it means here |
| --- | --- |
| **Event** | A small note saying what happened. A tap on the shoulder, not a report |
| **Outbox** | The table where events are written down before anyone is told |
| **Poll** | The client asks "anything new since number 41?". Like checking your letterbox |
| **Webhook** | The client leaves an address, and my server calls it. Like a doorbell |
| **Push** | One connection kept open the whole time. Switched off here |
| **Cursor** | A bookmark: the number of the last event the client has seen |
| **Subscription** | "Send this kind of event to this address", for 24 hours |
| **Challenge** | A random value the address must send back before it gets any event |
| **Signature** | Proof that a webhook really came from my server and wasn't changed |
| **Dead-letter queue** | The box for messages that failed every try |

## The events

| Event | Sent when | What it says |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saves an order | Order number, date, customer name, total, currency |
| `sales.threshold_reached` | An order takes a month from below the target to the target or above | Month, total at that moment, target, currency |

- The target is the company's `monthly_sales_target`, which an admin already sets with `update_company_playbook` (step 10). With no target set, the event never happens.
- The month is the order's own date, not the day it was typed in.
- Orders from a CSV import count towards the target, but don't each send `order.created`: a file of 2,000 old orders would send every subscriber 2,000 messages. A later version could add a third event, `import.finished`, sent **once per file** ("300 orders imported"), however many rows it has. It isn't built in this step: for now, `get_import_status` shows how an import is going.
- If the target is set after the month has already passed it, no event is sent for that target. Nothing was crossed.

## The major code changes

If you only read six things, read these. They carry almost every result in this step.

| # | What | File | In one breath |
| --- | --- | --- | --- |
| 1 | `recordOrderEvents()` | `src/events/outbox.ts` | Writes the order's events inside the order's own transaction, and checks if the target was crossed |
| 2 | `publishEvents()` | `src/events/publish.ts` | Reads the outbox, asks each member's Durable Object who subscribed, and queues one message per delivery |
| 3 | `deliverEvent()` | `src/events/publish.ts` | Checks the membership and for duplicates, signs the event and sends it once |
| 4 | `eventsFor(tenant)` | `src/events/subscriptions.ts` | Answers the client's poll and subscribe requests, for one user in one company |
| 5 | `checkWebhookUrl()` | `src/events/webhook-url.ts` | Decides if an address is safe to call |
| 6 | `beginDelivery()` and `finishDelivery()` | `src/state/user-state.ts` | Remember what was sent, so a repeated message isn't sent twice |

## The files, and what each important piece does

### New files

| File | Important pieces | What they do |
| --- | --- | --- |
| `src/events/definitions.ts` | `OrderCreatedPayload`, `SalesThresholdReachedPayload` | Zod 4 schemas for what each event says. They are strict: an extra field, such as an email, is refused |
| | `EVENTS` | Both events with the description the model reads. It names the tool to call next |
| `src/events/outbox.ts` | `recordOrderEvents` | Writes the events a new order causes. `announceOrder: false` is for CSV imports |
| | `readEventsAfter`, `readRecentEvents`, `readEvent` | Read events after a cursor, the latest ones, or one by its ID |
| | `readUnpublished`, `markPublished` | Find what still has to be sent, and mark it done. `markPublished` also clears events older than 30 days |
| `src/events/messages.ts` | `EventMessageSchema` | The two queue messages, `publish` and `deliver`. IDs only |
| | `requestPublish` | Puts "this company has news" on the queue. It never throws, because the order is already saved |
| | `newWebhookId` | A random ID for one delivery, kept through every retry |
| `src/events/publish.ts` | `publishEvents`, `deliverEvent`, `postOnce` | Find the subscribers, check, sign and send |
| | `eventRetryDelay` | Waits 30, 90, 240, then 420 seconds between tries |
| | `handleEventBatch`, `handleDeadEventBatch` | The consumers of the queue and of its dead-letter queue |
| | `queueCatchUp` | The hourly job: one message per company |
| `src/events/subscriptions.ts` | `eventsFor` | Sets up the SDK's `EventsExtension` for this request's user, with push off |
| | `subscriptionStore` | Saves subscriptions in the user's own Durable Object |
| `src/events/webhook-send.ts` | `sendWebhook` | The only place that calls a client's address. 10-second limit, no redirects, reads at most about 4 KB of the answer |
| `src/events/webhook-url.ts` | `checkWebhookUrl`, `isPublicAddress`, `resolveHost` | Check the address, and look its name up with Cloudflare's DNS |
| `src/tools/list-recent-events.ts` | `registerListRecentEvents` | The fallback tool. Takes `name`, `cursor` and `limit` (1 to 50, default 10) |
| `db/migrations/0018_event_outbox.sql` | `event_outbox`, `sales_targets_reached` | Both tables with forced row-level security. The Worker may mark an event published but can't change what it says |

### Files I changed

| File | What changed | Why |
| --- | --- | --- |
| `src/state/user-state.ts` | Two new tables and the methods `putSubscription`, `getSubscription`, `deleteSubscription`, `listSubscriptions`, `dropSubscriptions`, `beginDelivery`, `finishDelivery` | Each person's subscriptions live in their own object |
| `src/tools/create-order.ts`, `src/tools/draft-order.ts` | Call `recordOrderEvents` inside the transaction and `requestPublish` after it | These are the two ways a person saves an order |
| `src/imports/consumer.ts` | Imported orders count towards the target, but send no `order.created` | A big file must not send thousands of messages |
| `src/server.ts` | Adds the Events extension, an `events` capability for older drafts, the new tool, and instructions for the model | Clients can see that the server has events |
| `src/index.ts` | `queue()` now serves four queues, and there is a new `scheduled()` handler | The events queue, its dead-letter queue and the hourly job |
| `cloudflare.config.ts` | The new queues, the `EVENTS` binding and the cron trigger | Cloudflare has to know about them |
| `TENANCY.md` | A new "Events" section | How companies are kept apart |

## Which account and which database each client uses

| Client | Signed in as | Company | Neon database | Hyperdrive binding |
| --- | --- | --- | --- | --- |
| Claude | Usama Hussain, admin | Usama Hussain's company (shared tier) | `neondb` | `HYPERDRIVE` |
| MCP Inspector, first tests | Usama Hussain, admin | Usama Hussain's company | `neondb` | `HYPERDRIVE` |
| ChatGPT | Daud Ahmad, admin | Daud Ahmad's company (dedicated tier) | `stockroom_dedicated_1` | `HYPERDRIVE_DEDICATED_1` |
| Claude and MCP Inspector, last tests (26 December) | Usama Hussain, invited as a **member** | Daud Ahmad's company | `stockroom_dedicated_1` | `HYPERDRIVE_DEDICATED_1` |

The last row is my favourite test. One person belongs to two companies, and the company chosen while connecting decides everything: the database, the events and the Durable Object. Nobody can pick a company from inside a tool. And the second owner could not read the first one's records from the other company (of which the latter is an admin).

I counted the rows in both databases afterwards. Each company's rows are only in its own database:

| | `neondb` | `stockroom_dedicated_1` |
| --- | --- | --- |
| Usama's company | 134 orders, 12 events, 2 targets reached | 0, 0, 0 |
| Daud's company | 0, 0, 0 | 130 orders, 6 events, 0 targets reached |

## From an order to a subscriber

```
create_order
  one transaction: order + its lines + its events (event_outbox)      <- all saved, or none
  after the commit: a small "publish" message on the events queue     <- the tool call ends here
queue consumer
  "publish": read the outbox, find the subscribers, queue one "deliver" message each
  "deliver": check membership, check the address, sign, POST once
hourly job
  asks for every company's outbox to be looked at again
```

**Why an outbox?** Think of a shop that writes "tell the manager" in the same line of the same book as the sale. Saving the order and then sending a message are two actions, and the server can stop between them. Writing the event down with the order is one action.

| What goes wrong | What happens |
| --- | --- |
| The order is rolled back, or was only a preview | Its event is rolled back with it. Nothing is sent |
| The order is saved, but the queue message is lost | The event is still in the outbox, marked unpublished. The hourly job sends it |
| A client is slow or down | Only its own message waits. It is tried 5 times over about 13 minutes, then goes to the dead-letter queue and is logged |
| A message arrives twice | The subscriber's `UserState` remembers what was sent and skips it. If a copy still gets out, it has the same `eventId` and `webhook-id`, so the receiver can drop it |
| A client was away | It polls, or subscribes again, with its last cursor. Events are kept for 30 days |

## Following one request: the happy path

This is order **#1130** for Ahmed Traders, PKR 5,700, in the dedicated company on 26 December. I followed this one because it has evidence at every stage. Times are UTC; add 5 hours for Pakistan.

| # | Time | What happens | Where it leaves a mark |
| --- | --- | --- | --- |
| 1 | 04:33:43 | The Inspector sends `events/subscribe` with its webhook address. My server checks the address and sends a challenge. The Inspector echoes it | Durable Object: one row in `event_subscriptions`, and one in `write_calls`, because subscribing counts towards the rate limit |
| 2 | 04:35:06.5 | `create_order` arrives. The server checks the token, reads the membership in D1 and picks the dedicated database | Log: `tenant routed`. D1 is only read |
| 3 | 04:35:06.5 | The rate limit is checked | Durable Object: one row in `write_calls` |
| 4 | 04:35:06.7 | One transaction saves the order, its lines and event number 6 | Neon: `orders`, `order_items`, `event_outbox` with `published_at` empty |
| 5 | Right after | The tool answers. A `publish` message goes to the queue | Queue: one message, for a moment |
| 6 | 04:35:10.7 | The consumer reads the outbox, asks **two** members' objects who subscribed, and finds one | Neon: `published_at` is filled in. Log: `events published`, `events: 1`, `deliveries: 1` |
| 7 | 04:35:14.2 | The `deliver` message is picked up. The membership is checked again and the delivery is noted | Durable Object: a row in `event_deliveries` with `started_at` |
| 8 | 04:35:14.9 | The event is signed, sent and accepted | Durable Object: `sent_at` is filled in. Log: `event delivered`, `attempts: 1` |
| 9 | 04:36:01 | The Inspector's next poll finds the same event | Nothing is written. A poll only reads |

From saved to delivered took about **8 seconds**. The sending itself took 0.7 seconds, and the rest was mostly waiting for the queue. The poll got there after 54 seconds, because it only asks once a minute.

![The same order by both methods](mcp-inspector-same-order-both-methods.png)

### What changes in another case

| The request | What is different |
| --- | --- |
| A **preview** (not confirmed) | The transaction is rolled back. No order, no event, no message. The rate limit still counts it |
| Nobody has subscribed | The event is saved and marked published with `deliveries: 0`. Poll and `list_recent_events` still show it |
| The order reaches the target | Two event rows and one `sales_targets_reached` row, all in the same transaction |
| A CSV import | Orders only, and at most one target event for each month and target. No `order.created` |
| `list_recent_events` | A read from Neon. Nothing is written |

## What lands where

| Store | What this step writes | What it doesn't hold |
| --- | --- | --- |
| **Neon** | `event_outbox` and `sales_targets_reached`, next to the orders | Webhook addresses and secrets |
| **Durable Object** (`UserState`) | `event_subscriptions`, `event_deliveries`, and a `write_calls` row for each change | What the event says |
| **Queue** | Short messages with IDs only | Customer names, addresses, secrets |
| **D1** | No event data. It is read for the members and their roles, and holds sign-in data: 2 users, 2 companies, 3 memberships, 1 accepted invitation | Any business data |
| **KV** | No event data. It holds copies of each company's settings and playbook. Changing them deletes the copy | Events and subscriptions |
| **Logs** | One line per stage, with IDs only | Payloads, addresses, secrets |

The event code reads the target straight from Neon, not from KV. A copy in KV can be a minute old, and that could announce the wrong target.

## The screenshots: the evidence

Times in this section are Pakistan time, as the screenshots show them.

### Part 1: ChatGPT and Claude create orders

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [chatgpt.png](chatgpt.png) | I ask for one Oak Office Desk for Data Darbar Stores. The order form opens with a preview of Rs 45,500 | The tools and the widget from earlier steps still work in ChatGPT |
| [chatgpt-2.png](chatgpt-2.png) | The same preview with **Place order**. ChatGPT says nothing is saved yet | A preview saves nothing, so there is no event either |
| [chatgpt-confirmation.png](chatgpt-confirmation.png) | "Order #1125 created" | The order and its event are saved in the dedicated database |
| [chatgpt-sales-target-confirmation.png](chatgpt-sales-target-confirmation.png) | ChatGPT asks for my permission before it sets `monthly_sales_target` to 249,850 | A change needs my yes. This target never brought an event (see Gotchas) |
| [claude.png](claude.png) | The same order in Claude, also **#1125** | Two companies have their own order numbers. It isn't the same order |

![ChatGPT order created](chatgpt-confirmation.png)

![Claude order created](claude.png)

### Part 2: asking "what's new?" in Claude

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [claude-polling.png](claude-polling.png) | I ask "What's new in my company?" three times. Claude calls `list_recent_events` each time. Twice there is nothing new, then order #1127 for Jinnah Stationers appears | The fallback works. Claude is never told anything, but it can ask |

![Claude asks for recent events](claude-polling.png)

Claude also noticed that #1125 and #1126 look like the same order entered twice. The server didn't tell it that.

### Part 3: events by poll in MCP Inspector

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [mcp-inspector-order-created.png](mcp-inspector-order-created.png) | `create_order` saves #1128 for Indus Workspace Solutions, PKR 111,000 | The start of the test: a real order through a real tool |
| [MCP-Inspector-poll-event.png](MCP-Inspector-poll-event.png) | The event of #1128 arrives by poll, 5 seconds after it was saved. The payload is valid, with 0 gaps, 0 errors and 0 duplicates | Poll works. Both events offer poll and webhook |
| [mcp-inspector-order-created-polling.png](mcp-inspector-order-created-polling.png) | #1131, PKR 180,000. Only `order.created` arrives, not the target event | My mistake: I had changed the wrong setting (see Gotchas) |
| [mcp-inspector-order-sales-threshold.png](mcp-inspector-order-sales-threshold.png) | #1132 brings **both** events, with the same time to the millisecond | They were saved in one transaction. December reached 1,017,750 against 1,000,000 |

![Both events by poll](mcp-inspector-order-sales-threshold.png)

### Part 4: events by webhook

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [mcp-inspector-order-created-webhook.png](mcp-inspector-order-created-webhook.png) | #1133 for Green Valley Interiors arrives by webhook. The subscription ends after 24 hours, and the secret is hidden | My first real webhook worked |
| [cloudflare-webhook-event-delivered.png](cloudflare-webhook-event-delivered.png) | The Cloudflare log for the same `eventId`, `5d9196a4…`: `event delivered`, `attempts: 1` | The sender and the receiver agree. It worked on the first try |
| [mcp-inspector-sales-threshold-webhook.png](mcp-inspector-sales-threshold-webhook.png) | #1134 takes December to 1,036,450 against a new target of 1,025,000. Both events arrive by webhook | A raised target can be reached again, in the same month |
| [mcp-inspector-same-order-both-methods.png](mcp-inspector-same-order-both-methods.png) | #1130 of the other company: by webhook at 09:35:13 and by poll at 09:36:01 | It is the same event with the same ID, so a client can drop the copy. The webhook won by 48 seconds |

![First webhook received](mcp-inspector-order-created-webhook.png)

![The same event in the Cloudflare log](cloudflare-webhook-event-delivered.png)

### Part 5: behind the scenes in Cloudflare

| Screenshot | What it shows | What it proves |
| --- | --- | --- |
| [cloudflare-event-logs-1.png](cloudflare-event-logs-1.png) | 22:17:31, `eventType: scheduled`, cron `17 * * * *`, outcome `ok` | The hourly safety net runs |
| [cf-events-queue-triggered.png](cf-events-queue-triggered.png) | 22:17:33, `eventType: queue`, 2 messages | Two seconds later its messages arrive: one for each of my two companies |
| [cloudflare-durable-obj-subscriptions.png](cloudflare-durable-obj-subscriptions.png) | One row in `event_subscriptions`. `expires_at` is exactly 24 hours after `created_at`, and `principal` starts with `org:…:user:…` | The subscription is in one person's object, for one company |
| [cloudflare-durable-obj-deliveries.png](cloudflare-durable-obj-deliveries.png) | One row in `event_deliveries` for event `6f908b68…`, with `started_at` and `sent_at` | The memory that stops duplicates. This is order #1130 again |
| [cloudflare-logs-event-stream.png](cloudflare-logs-event-stream.png) | A request from Claude with `mcp-method: subscriptions/listen` and `text/event-stream` | Claude talks to my server with the 2026-07-28 protocol. It is **not** an Events subscription (see Observations) |

![Subscription in the Durable Object](cloudflare-durable-obj-subscriptions.png)

![Delivery in the Durable Object](cloudflare-durable-obj-deliveries.png)

## Testing Observations

Real webhook: tested on the deployed server on 26 December 2026 with MCP Inspector. The order.created event arrived, and the Cloudflare log shows "event delivered". ChatGPT: it did not subscribe. My account has no paid plan, and OpenAI says Free and Go accounts can't create event-triggered tasks. In ChatGPT, list_recent_events is the fallback.

## Why I needed MCP Inspector

Claude and ChatGPT could test the tools, but neither gave me a way to subscribe. Without the Inspector, I could only have shown that events are **saved**, not that they **arrive**.

I ran the Inspector on my computer and tested it against the **deployed** server, not a local copy. It did three jobs:

1. **A client that knows Events.** It lists both events and shows their schemas.
2. **A poller.** It asks once a minute, checks each payload and counts gaps and duplicates.
3. **A webhook receiver.** My computer has no public address, so a temporary Cloudflare tunnel passed the calls on to the Inspector's `/webhooks/events` address.

## Active, terminated and completed

In step 14, "Completed" and "Terminated" described a **Workflow** that makes a report. This step added no Workflow, and I didn't run or cancel a report while testing it. Here the words belong to a **subscription** and a **delivery**:

| State | What it means | Did I see it? |
| --- | --- | --- |
| Subscription **active** | The address passed the challenge. Events are sent there | Yes, in both companies |
| Subscription **terminated** | The Inspector's word when the challenge failed (`challenge_failed`). Nothing was saved, so nothing is sent | Yes. My address was missing `/webhooks/events` (no screenshot) |
| Subscription **expired** or ended | 24 hours passed without a renewal, or the client unsubscribed | Not live. It is covered by the tests |
| `event delivered` | The receiver accepted it. This is the "completed" of this step | Yes, 4 times, always on the first try |
| `event failed` | It may work later, so the queue tries again | Not live. Tests only |
| `event refused` | It will never work, so there is no retry | Not live. Tests only |
| `event message gave up` | All 5 tries failed | Not live. Tests only |

**And cancelling a report?** The report tools were copied from step 14 and work the same way. Claude and ChatGPT couldn't cancel a report there, because `tasks/cancel` is a message from the client **app** and not a tool the model can call. The full story, with the Completed and Terminated screenshots, is in [step 14's notes](../step-14-tasks/NOTES.md#completed-or-terminated-both-can-mean-cancelled).

**Subscribing has the same problem.** `events/subscribe` is also a message from the app, not a tool. So when I asked ChatGPT to subscribe, the model had nothing to call.

## From an event to a report task or a widget

An event can't open a widget or start a task. It is a tap on the shoulder: the model hears the news, then calls a tool, and the **tool** brings the widget or the task. Each event's description names that tool and says which field goes where.

| Event | The model can show | The model can offer |
| --- | --- | --- |
| `order.created` | `list_orders` for that customer and day → the orders table | |
| `sales.threshold_reached` | `get_sales_summary` for that month, by product → the sales chart | `generate_sales_report` for that year → a task with a progress card |

**Showing is free, starting needs a yes.** The two "show" tools only read, so the model may call them as soon as the event arrives. A report saves something, so the user must say yes, either now or in advance ("when we reach the target, make the report"). An event is never a yes: anyone in the company who saves an order can cause one, and it carries text that somebody typed.

### Example flow: December reaches its target

Before: an admin has set the monthly target to PKR 5,000,000, and the user has asked, "Tell me when we reach this month's target."

| | Who | What happens |
| --- | --- | --- |
| 1 | A colleague | Saves order 1042 for PKR 185,000. It takes December from 4,935,000 to 5,120,000 |
| 2 | The server | Saves the order and both events together, then delivers them |
| 3 | The client | Receives the event below |
| 4 | The model | "December has reached its target: PKR 5,120,000 against 5,000,000." Calls `get_sales_summary` with `{"group_by": "product", "from": "2026-12-01", "to": "2026-12-31"}` |
| 5 | The user | Sees the **sales chart**. The model asks, "Shall I make the 2026 report?" |
| 6 | The user | "Yes, please." |
| 7 | The model | Calls `generate_sales_report` with `{"year": 2026}` |
| 8 | The server | Answers at once with a **task**. The user watches the progress card turn into the report |

```json
{
  "eventId": "7b0c3c1e-5f0e-4c55-9a53-0d6a3f1f2b11",
  "name": "sales.threshold_reached",
  "timestamp": "2026-12-25T10:15:00.000Z",
  "data": { "month": "2026-12", "total": 5120000, "threshold": 5000000, "currency": "PKR" },
  "cursor": "57"
}
```

If the user had said at the start, "and make the year's report when it happens", steps 5 and 6 fall away.

By the time the model acts, more orders may have come in. So the chart can show more than the event's total, and the chart is the one to trust.

`test/events/flow.test.ts` runs this flow through `/mcp`, from the order to the finished report. The test plays the model's part, so it proves the tools and values fit together. It doesn't prove what a real model will decide to do: that has to be tried in a client.

## The fallback: `list_recent_events`

Most clients can't subscribe yet, but every client can call a tool. So the user can *ask* "what's new?" where they can't be *told*. The tool reads the same outbox as polling and webhooks, so an event has the same `event_id` everywhere.

- The first call shows the latest 10 events (up to 50). It also gives a `next_cursor`, a bookmark for "only what is newer than this".
- It never sends anything by itself, and its description tells the model not to promise notifications.

## Design decisions and tradeoffs

| Decision | Why | What it costs | If my assumption is wrong |
| --- | --- | --- | --- |
| Save the event with the order (outbox) | There is no moment where one exists without the other | One more table, and a second job to send it | If the order was saved but the message was lost, the event waits up to an hour |
| Send through a queue | The user never waits for a slow receiver | A few seconds of delay | If someone needs news in under a second, this is too slow |
| Small payloads | An event leaves my server, where my access checks no longer apply | The model must call a tool for details | If the client can't call tools, the event says very little |
| Subscriptions in each person's object | Secrets stay apart | One call per member for each publish | In a company with thousands of members this gets slow |
| The target is kept in Neon | It is saved or undone with the order | One more read for each order | None that I can see: the order needs Neon anyway |
| Remember what was sent | Queues may deliver a message twice | A row per delivery, for 30 days | If the receiver got it but its answer was lost, it gets a copy. The same `eventId` lets it drop that copy |
| Imports are silent | 2,000 old orders shouldn't send 2,000 messages | Nobody hears that an import finished | If managers want to know, `import.finished` is the answer |

### The trade-off: where subscriptions live

**I chose: each person's subscriptions live in their own `UserState` Durable Object** (`org:<orgId>:user:<userId>`, from step 11).

| | One object per user (chosen) | One object per company |
| --- | --- | --- |
| Sending a company-wide event | Must ask the object of every member, one call each | Ask one object, get the whole list |
| Whose secrets are together | Only that person's webhook addresses and signing secrets | Everyone's, in one place |
| Someone leaves the company | The member list comes from D1, so their object is never asked | Their entries must be found and deleted, or checked every time |
| A busy company | Work is spread over many objects | Every subscribe, renewal and delivery check goes through one object |
| New code | Reuses the object, its name and its isolation tests | A new class, a new name and new tests |

**Why:** for a small distributor with 5 or 20 members, 20 quick calls in the background cost very little, and nobody waits for them. In return, a bug in one person's object can never show a colleague's webhook secret, and removing a member needs no clean-up to be safe.

**When I would change it:** a company with thousands of members and many orders a minute. Each order would mean thousands of calls to find perhaps three subscribers. Then I would add one object per company holding only *who* is subscribed to *what*, and keep the addresses and secrets in each user's object.

**Why not change it now?**: Technically, the above design of having one storage area for users and their secrets/addresses and another for holding the information as to _who_ is subscribed to _what_, could work. But I followed the: _Simple is better than complex_ pattern here. For a company of 10 members, 3 subscribers, asking every member objects costs 10 calls while a company list/storage area would save only about M (num of members) - N (num of subscribers) - 1 (finding out the members who have subscribed) calls. However, **every subscribe, unsubscribe, expiry and removal must update both places. If one update fails, they disagree, and the worse case is quiet: someone who subscribed but is missing from the list never hears anything**. This would obviously require more glue code and extra tests which is probably not worth the effort for a small distributor. 
For a larger organization with frequent orders, however, this design's benefits would outweigh its drawbacks.

### Threshold state lives in Neon, not in a Durable Object

"Has December already reached 5,000,000?" is one row in `sales_targets_reached`, written in the order's own transaction. If a Durable Object remembered it, an order that was rolled back afterwards would leave it remembering something that never happened. In Neon they are saved or undone together. The orders of one company also take turns (the lock from step 6), so two orders saved at the same moment can't both announce it.

### Other choices

- **Poll and webhook are on, push is off.** The main reason is that **push would reach nobody new**. ChatGPT doesn't support it, Claude on the web and Claude Desktop don't support Events yet, and Claude Code, which does support push, can poll instead. Push also works only while the client keeps a connection open, and a manager most needs the news when they are away. And it would cost more: one open connection per subscription, with the server asking Neon again and again, so the database could never go to sleep.
- **The safety-net job runs hourly**, not every few minutes, so Neon can go to sleep in between.
- **A subscription lasts 24 hours** unless the client renews it, with at most 10 per person.

## Why a queue, and why not a Workflow

Step 14 didn't use a queue for its reports. **This step does**, because the job has a different shape:

| | A report (steps 13 and 14) | An event (this step) |
| --- | --- | --- |
| Shape | One long job with ordered steps | Many tiny jobs that don't depend on each other |
| Waiting | Can wait days for a person | Waits only for the next try |
| If one part fails | The same job continues from its last step | Only that one delivery is tried again |
| Best tool | Workflow | Queue |

A Workflow for each delivery would work, but it is a lot of machinery for one POST. Sending straight from `create_order` would be simpler, but the user would wait for every receiver, and a crash would lose the news.

## How it stores and imports data

- **Storing:** business data goes to Neon, in the company's own database. The person's subscriptions go to their Durable Object. The queue only carries IDs, so the consumer always reads the event fresh from Neon, under row-level security.
- **Importing:** nothing changed in how a CSV is read. The step 12 queue still saves the rows in small groups. The new part is that each group also checks the monthly target in the same transaction. I didn't run an import on the deployed server in this step; the tests cover it.
- **Cleaning up:** events are cleared after 30 days, but the newest always stays, so numbers are never used twice. A subscription ends after 24 hours and its delivery rows go with it.

## What happens when something goes wrong

| What breaks | What the user sees | What happens to the data | Seen live or in tests? |
| --- | --- | --- | --- |
| **Neon is down** while saving | The tool returns a clear error | Nothing is saved: no order and no event | Rollback: tests |
| **Neon is down** while sending | Nothing. The order was already saved | The queue tries again. The event stays in the outbox | By design |
| **The queue** refuses the message | Nothing. The order is saved | `published_at` stays empty, and the hourly job sends it later | Tests |
| **The Durable Object** is down while saving an order | The order is refused, because the rate limit can't be checked | Nothing is saved | Step 11 behaviour |
| **The Durable Object** is down while sending | Nothing | The message is tried again | By design |
| **D1** is down | Requests fail, because the membership can't be checked | Nothing is saved. Messages on the queue are tried again | By design |
| **KV** is down | Tools that read the cached settings or playbook may fail or show defaults. Events don't use KV | Nothing is lost | By design |
| **The receiver** is down | It hears nothing for now | 5 tries over about 13 minutes, then the dead-letter queue. The event stays readable for 30 days | Tests |
| **The receiver's answer is lost** | It may get the event twice | Same `eventId` and `webhook-id`, so it can drop the copy | Tests |
| **The address is private or unsafe** | The subscription is refused | Nothing is sent to that address | Tests |
| **The challenge fails** | The Inspector says "terminated" | No subscription is saved | **Seen live** |
| **The person leaves the company** | They get no more events | Checked before every send. If a delivery was already waiting, their subscriptions are deleted | Tests |
| **The Worker stops** halfway through publishing | Nothing | It runs again. Some deliveries may be queued twice, and `event_deliveries` catches them | Tests cover the repeated message |

"By design" means I read it in the code but didn't cause it myself.

## The Cloudflare dashboard

| Where I looked | What it tells me |
| --- | --- |
| **Workers Observability** | Every log line. Searching `eventId = "5d9196a4-…"` shows the story of one event |
| **Queues** | How many messages wait in the events queue and its dead-letter queue. Normally both are empty |
| **Durable Objects, `UserState`** | The tables of one object: `draft`, `draft_lines`, `write_calls`, and now `event_subscriptions` and `event_deliveries` |
| **Cron events** | The hourly run at 17 minutes past |

How to read the log lines:

| `step` in the log | Meaning |
| --- | --- |
| `events catch-up queued` | The hourly job ran |
| `events published` | Events were read from the outbox. `deliveries` says how many messages were queued |
| `event delivered` | The receiver accepted it |
| `event failed` | Will be tried again |
| `event refused` | Will never work |
| `event skipped` | Nobody to send it to any more |
| `event duplicate` | It was already sent |
| `event message will retry` | Something on our side failed, such as a database |
| `event message gave up` | It reached the dead-letter queue |

The queue logs nothing of mine when there is nothing to publish. That is why the hourly run at 22:17 shows two messages but no `events published` line.

## Gotchas

| Gotcha | What happened | Lesson |
| --- | --- | --- |
| **Two settings sound the same** | I set `sales_threshold` to 150,000 and waited for the target event. That setting only marks **one order** as large. The event uses `monthly_sales_target`, changed with `update_company_playbook` | Read which tool the event depends on |
| **The order must cross the line** | If the month is already past the target when it is set, nothing is sent | Set the target a little above the current total, then save an order |
| **Future orders count** | In Daud's company, ChatGPT set the target to 249,850, "that total plus 1,000". But the sample data has an order for 82,500 dated 29 December, and the server counts the whole month. December was already at 331,350, so no event came. The numbers fit exactly if ChatGPT added up only the orders until that day | "This month so far" and "this month" are different totals |
| **The webhook address needs its full path** | Without `/webhooks/events`, the challenge failed and the subscription was terminated | The address must be the receiver's exact path |
| **A temporary tunnel is temporary** | When it closes, its address stops working and deliveries start to fail | Unsubscribe first, and close the tunnel after testing |
| **`webhook-id` isn't `eventId`** | The first names one delivery, the second names the event | Use `eventId` to find copies |

## Observations and abnormalities

- **ChatGPT's text and its widget disagreed.** The widget says "Order #1125 created", while the text below still says "No order has been saved yet". The text was written before I pressed the button. The order was really saved.
- **Two orders with the same number.** Both companies have an order #1125, #1126 and so on. An order number only means something inside its company. The `eventId` is the one that is unique.
- **An event with nobody listening is normal.** The log shows `deliveries: 0` for every event before my first webhook. They still arrived by poll, because a poll reads the outbox and doesn't need the queue.
- **Two events, one moment.** #1132 and its target event have exactly the same time, because they share a transaction.
- **The queue takes a few seconds.** Events were marked published between 2.6 and 10.7 seconds after the order.
- **Two clocks.** The Inspector says it received #1130's event at 09:35:13, but the server's own record says it started sending at 09:35:14. My computer's clock is about a second behind.
- **Claude's `subscriptions/listen` isn't an Events subscription.** It is a standard MCP request for hearing about changes to the server, such as a changed tool list. The names are easy to mix up.
- **No errors.** From the first order to the last test, the Worker's log had no error lines. That also means I never saw a live retry.

## How this step fits with steps 11 to 14

Each step answers a new question about work that doesn't fit inside one request:

| Step | The question | The answer | What the user does |
| --- | --- | --- | --- |
| 11 | How do I remember a half-finished order? | Durable Objects | Comes back to a draft |
| 12 | How do I handle 600 rows without waiting? | Queues | Asks for the import's status |
| 13 | How do I run one long job that waits for a person? | Workflows | Asks for the report's status |
| 14 | How does the client follow that job in a standard way? | Tasks | Watches a progress card |
| 15 | How does the client hear about something it **didn't start**? | Events | Nothing. The news comes to them |

The big difference is who begins. A task follows work that **I** asked for. An event tells me about something a **colleague** did.

### The Durable Object, step by step

It is the same `UserState` class each time, one object per person per company:

| Step | What it does |
| --- | --- |
| 11 | The star: drafts, the 24-hour alarm and the rate limit |
| 12 | Only the rate limit. An import costs one count, not one per row |
| 13 | Only the rate limit, for starting and approving a report |
| 14 | The same, also for `generate_sales_report` |
| 15 | Important again: it keeps webhook subscriptions and remembers what was sent. For the first time, **background work** uses it too, and not only the person's own requests |

### The queue, step 12 and step 15

| | Step 12: imports | Step 15: events |
| --- | --- | --- |
| Carries | The rows to save | Only IDs |
| Writes | Orders into Neon | A POST to someone else's server |
| Stops duplicates with | `import_rows` in Neon | `event_deliveries` in the Durable Object |
| Before each message, checks | That the person who started it still may do it | That the person who receives it is still a member |
| Tries | Up to 4 | Up to 5, with growing waits |

## Webhook addresses

A client gives us an address and we call it, so a bad address could make our server call somewhere it shouldn't. Before **every** send, the server checks for itself:

1. `https` only, on the normal port, with no password in the address, and not this server itself.
2. Not a local name (`localhost`, `.internal` and so on).
3. Every IP address the name points to is public. One private address is enough to refuse.
4. Redirects are never followed.
5. No answer within 10 seconds counts as a failure.

Before an address gets its first event, it must also pass a **random challenge**: our server sends it a random, one-time value, and the address must send the same value back. A stranger's server doesn't know to do that, so nobody can point our events at it. The challenge proves that the receiver *agreed*. The checks above decide whether the address is *safe to call*. We need both.

**What this doesn't cover:** we look the name up, then `fetch` looks it up again. A Worker can't tell `fetch` to use the address we just checked, which the Events spec asks for. Someone who changes their DNS in the moment between the two lookups isn't caught by our check. HTTPS is a second lock here: Cloudflare says a Worker's calls to outside hosts that aren't behind Cloudflare require a valid certificate, and an internal machine shouldn't have one for the attacker's name.

**What would be stronger:** an allowlist, so we only ever call host names we have approved, such as ChatGPT's. The cost is that every new client's address must be approved first.

## Tenant isolation

- Every event row has the company, the user and the request (the step 7 envelope). `event_outbox` and `sales_targets_reached` have the same forced row-level security as the other tables.
- Queue messages hold IDs only: no customer names, no webhook addresses, no secrets.
- A subscriber is looked up only among the current members of the event's own company, and membership is checked again right before each send.
- The company and user IDs never go into what a subscriber receives.
- The person who made the order isn't re-checked before sending. The order was really saved, and that stays true if they leave. What matters is who *receives* it.

## Client support

As the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) said on 25 December 2026:

| Client | Events in the matrix | What I saw |
| --- | --- | --- |
| claude.ai and Claude Desktop | Not supported yet | The tools and `list_recent_events` work |
| Claude Code | Supported, as an experiment | Not tried |
| ChatGPT | Webhooks, but from an older draft | It didn't subscribe: my account has no paid plan. The tools work |
| MCP Inspector | Not checked | **Poll and webhook both work** |

- ChatGPT's guide says the `webhook-id` header should equal the event's ID, while the Events spec says it must not be made from it. My server follows the spec. I haven't tested if ChatGPT accepts that.
- The example flow above needs a client with events, widgets and tasks together. I haven't tried one. Where a client has no widgets, the same tools answer in text, and where it has no tasks, the report comes back with a `report_id` to check.

## Better options I'd suggest (not built)

| Idea | Why it would be better | Why I didn't |
| --- | --- | --- |
| Make `sales_threshold` clearer, for example `large_order_amount` | I confused it with the monthly target myself | It comes from an earlier step, and renaming it breaks what already uses it |
| Say when a new target is already passed | "December is already at 331,350" would have saved me a confused test | It needs a change in `update_company_playbook` |
| An `import.finished` event, once per file | Managers would hear that an import is done | Two events were enough for this step |
| A list of allowed webhook hosts | Stronger than checking each address | Every new client would need approval first |
| A list per company of who subscribed | Faster for a very large company | Two places that must always agree |
| Log the event IDs in `events published` too | One search would show the whole life of an event | Today the `requestId` joins the lines |

## Tests

`test/events/` has the tests for this step: rollbacks and previews, two orders at once, a lost queue message, retries, duplicates, a slow receiver, a removed member, two companies, refused addresses, and the fallback tool. They use a stand-in for the internet and the queue. The whole suite passed on 25 December: 710 tests. Sending to a real webhook was tested by hand on the deployed server (see Testing Observations).

| Test file | What it proves |
| --- | --- |
| `definitions.test.ts` | Payloads are strict, with no emails, phone numbers or company IDs |
| `outbox.test.ts` | An event is saved with its order or not at all. The target is announced once |
| `subscriptions.test.ts` | Poll, subscribe, challenge, the limit of 10, and catching up after being away |
| `delivery.test.ts` | Signing, retries, slow receivers, removed members, two companies |
| `webhook-url.test.ts` | Private addresses and redirects are refused |
| `list-recent-events.test.ts` | The fallback tool, isolation, and copies being dropped |
| `flow.test.ts` | From an order to both events, two widgets and a finished report |

**Not proven:** a live retry, a live dead letter, a live removal of a subscriber, and ChatGPT as a webhook receiver.

## Project defence

Video link: _to be added_

## Questions

1 B, 2 A, 3 D, 4 C, 5 D, 6 A, 7 D, 8 B, 9 C, 10 D, 11 A, 12 B, 13 A, 14 C, 15 D. 12 out of 15 were correct. Missed: `Q5`, `Q8`, `Q9`. 

## Reflection

_What I learned_: I learned about the 2 additional ways events can be subscribed to, including webhooks and server pushes. I also learned which clients support these events and tested chiefly with MCP Inspector.

_What was hard and how I overcame it_: The hard part was understanding the entire flow of the request and the difference between pushes, webhooks and how they are different from Server-Side Events and web sockets. I used Zia-Tutor AI to understand these concepts and how security is maintained with webhooks.

_What I will learn next_: I will study about events and their support in more depth from each respective client's documentation.
