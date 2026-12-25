# Step 15 notes: Events (telling clients when something happens)

**Live MCP URL:** not deployed yet

> 🏬 **Stockroom's ask:** Stockroom's managers want to hear when a new order comes in, or when a month reaches its sales target, instead of asking again and again.

## The events

| Event | Sent when | What it says |
| --- | --- | --- |
| `order.created` | `create_order` or `submit_draft` saves an order | Order number, date, customer name, total, currency |
| `sales.threshold_reached` | An order takes a month from below the target to the target or above | Month, total at that moment, target, currency |

- The target is the company's `monthly_sales_target`, which an admin already sets with `update_company_playbook` (step 10). With no target set, the event never happens.
- The month is the order's own date, not the day it was typed in.
- Orders from a CSV import count towards the target, but don't each send `order.created`: a file of 2,000 old orders would send every subscriber 2,000 messages. A later version could add a third event, `import.finished`, sent **once per file** ("300 orders imported"), however many rows it has. It isn't built in this step: for now, `get_import_status` shows how an import is going.
- If the target is set after the month has already passed it, no event is sent for that target. Nothing was crossed.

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

## The trade-off: where subscriptions live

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

## Threshold state lives in Neon, not in a Durable Object

"Has December already reached 5,000,000?" is one row in `sales_targets_reached`, written in the order's own transaction. If a Durable Object remembered it, an order that was rolled back afterwards would leave it remembering something that never happened. In Neon they are saved or undone together. The orders of one company also take turns (the lock from step 6), so two orders saved at the same moment can't both announce it.

## Tenant isolation

- Every event row has the company, the user and the request (the step 7 envelope). `event_outbox` and `sales_targets_reached` have the same forced row-level security as the other tables.
- Queue messages hold IDs only: no customer names, no webhook addresses, no secrets.
- A subscriber is looked up only among the current members of the event's own company, and membership is checked again right before each send.
- The company and user IDs never go into what a subscriber receives.
- The person who made the order isn't re-checked before sending. The order was really saved, and that stays true if they leave. What matters is who *receives* it.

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

## Other choices

- **Poll and webhook are on, push is off.** The main reason is that **push would reach nobody new**. ChatGPT doesn't support it, Claude on the web and Claude Desktop don't support Events yet, and Claude Code, which does support push, can poll instead. Push also works only while the client keeps a connection open, and a manager most needs the news when they are away. And it would cost more: one open connection per subscription, with the server asking Neon again and again, so the database could never go to sleep.
- **The safety-net job runs hourly**, not every few minutes, so Neon can go to sleep in between.
- **A subscription lasts 24 hours** unless the client renews it, with at most 10 per person.

## Client support

As the MCP client matrix said on 25 December 2026: Claude on the web and Claude Desktop don't support Events yet. Claude Code does, as an experiment. ChatGPT supports webhooks, but follows an older draft, so it still has to be tried against the deployed server. Its guide also says the `webhook-id` header should equal the event's ID, while the Events spec says it must not be made from it. This server follows the spec, so check that ChatGPT accepts our deliveries.

The example flow needs a client with events, widgets and tasks together, and I haven't tried one yet. Where a client has no widgets the same tools answer in text, and where it has no tasks the report comes back with a `report_id` to check.

## How to trigger each event and check it arrived

These steps need the deployed server, and a company that has the sample data.

| Event | How to trigger it (in any client, as an admin) |
| --- | --- |
| `order.created` | "Create an order for Data Darbar Stores: 1 Oak Office Desk, dated today." Then confirm it |
| `sales.threshold_reached` | 1. "What are this month's total sales?" 2. "Set our monthly sales target to **that total plus 1,000**." 3. Create the same order again. It takes the month past the target, so **both** events are sent |

To trigger the second one again in the same month, raise the target above the new total first.

**Did it arrive?** Look in three places, and compare the event ID:

1. **The tool:** "List the recent events" shows the event. This proves it was *saved*.
2. **The client:** the message appears in a client that subscribed. This proves it was *received*.
3. **The Worker's logs** (Cloudflare dashboard, this Worker, Observability): search for the event ID. `event delivered` means the webhook accepted it. `event duplicate` means a second copy was stopped. `events published` with `"deliveries":0` means nobody was subscribed by webhook.

| Client | What I can test | How |
| --- | --- | --- |
| **Claude** (web and Desktop) | The fallback tool. It can't subscribe yet | Trigger an event, then ask "What's new in my company?" Trigger another and ask "Anything new since then?" |
| **ChatGPT** | A real webhook, and the fallback tool | Refresh the plugin so it finds the events. In a cloud chat: "Subscribe to order.created and tell me about each new order." Then create an order from **Claude**, connected to the *same* company |
| **MCP Inspector** | Reading the events directly | Set **Protocol Era** to **Modern**. In **Events**, poll `order.created`, trigger one, and poll again |
| **Claude Code** in a terminal (optional) | Subscribing by poll | Version 2.1.345 or newer, with `CLAUDE_CODE_EXPERIMENTAL_MCP_EVENTS` set to `1` and the server added with `claude mcp add` |

**Another company's events:** connect a second client to a different company and ask for the recent events. Neither list may show the other's event IDs.

**A duplicate:** poll twice from the same cursor in the Inspector. The event comes back with the *same* `eventId`, which is how a client knows to ignore it.

## Tests

`test/events/` has the tests for this step: rollbacks and previews, two orders at once, a lost queue message, retries, duplicates, a slow receiver, a removed member, two companies, refused addresses, and the fallback tool. They use a stand-in for the internet and the queue. Sending to a real webhook has not been tried yet.
