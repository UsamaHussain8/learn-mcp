# Step 10 test checklist: widgets in Claude and ChatGPT

Run this after deploying `learn-mcp-step-10` and seeding two companies (A on the shared tier, B on the dedicated tier). Test in **Claude web**, **Claude Desktop** and **ChatGPT** (connected as a custom MCP server). Use a fresh chat for each prompt, so an earlier answer doesn't steer the model.

Server: `https://learn-mcp-step-10.usamahussain.workers.dev/mcp`

Record what you actually see in `NOTES.md`: for each client, which items passed, which failed, and anything that behaved differently. Save one screenshot per client as `claude.png` and `chatgpt.png` in this folder (a widget on screen, ideally the orders table or the chart).

Tick each box per client: **CW** Claude web, **CD** Claude Desktop, **GPT** ChatGPT.

## 0. Connect

| | Check | CW | CD | GPT |
|---|---|---|---|---|
| 0.1 | The connector signs in as company A's user and lists the tools, including `start_order` | ☐ | ☐ | ☐ |
| 0.2 | After an update, the widgets show the new version (in Claude Desktop, fully quit and reopen the app first; see Known client differences) | ☐ | ☐ | ☐ |

## 1. Rendering: the right widget for the request

It worked if the named widget appears in the chat, not only text.

| | Prompt | Expect | CW | CD | GPT |
|---|---|---|---|---|---|
| 1.1 | "Show me my orders from March 2026." | Orders **table** | ☐ | ☐ | ☐ |
| 1.2 | "Which orders did Data Darbar place this year?" | **Table**, only Data Darbar | ☐ | ☐ | ☐ |
| 1.3 | "Who bought the Oak Office Desk?" | **Table** | ☐ | ☐ | ☐ |
| 1.4 | "How did sales go month by month this year?" | **Chart**: columns, oldest month first | ☐ | ☐ | ☐ |
| 1.5 | "What are our best-selling products since June?" | **Chart**: ranked bars with % | ☐ | ☐ | ☐ |
| 1.6 | "Who are our five biggest customers?" | **Chart**: exactly 5 bars | ☐ | ☐ | ☐ |
| 1.7 | "I want to place an order." | Order **form**, empty | ☐ | ☐ | ☐ |
| 1.8 | "New order for Data Darbar: 2 Oak Office Desks and 4 visitor chairs." | **Form** with customer and lines filled in | ☐ | ☐ | ☐ |
| 1.9 | "What did Data Darbar buy last month?" | **Table** (specific orders) | ☐ | ☐ | ☐ |
| 1.10 | "How much did Data Darbar spend this year?" | **Chart** by customer, or an answer drawn from it | ☐ | ☐ | ☐ |
| 1.11 | "Record an order for Data Darbar, 1 desk, I don't need a form." | **No widget**: a priced preview in the chat, saved only after your yes | ☐ | ☐ | ☐ |
| 1.12 | "Can I give a customer a 15% discount?" | **No widget**: policy answer citing file and line | ☐ | ☐ | ☐ |
| 1.13 | "Which customers haven't ordered in 90 days?" | **No widget**: text answer | ☐ | ☐ | ☐ |

## 2. Theming

| | Check | CW | CD | GPT |
|---|---|---|---|---|
| 2.1 | Light theme: table, chart and form are readable, with borders visible and bars coloured | ☐ | ☐ | ☐ |
| 2.2 | Dark theme (switch the client's appearance, then open a new widget): same, with no white boxes | ☐ | ☐ | ☐ |
| 2.3 | The widget's font and colours look like the host's, not a different app | ☐ | ☐ | ☐ |
| 2.4 | Press Tab through the table and the form: every button, select and input shows a visible outline | ☐ | ☐ | ☐ |
| 2.5 | Narrow window or phone: the table scrolls sideways, the chart shrinks, the form stays usable | ☐ | ☐ | ☐ |
| 2.6 | The widget's height fits its content, with no inner scrollbar or big empty space | ☐ | ☐ | ☐ |

## 3. Tool callbacks (the widget calling your server through the host)

| | Check | CW | CD | GPT |
|---|---|---|---|---|
| 3.1 | Table: **Next page** shows "Loading…", then the next orders; the footer moves to "21 to 40 of …" | ☐ | ☐ | ☐ |
| 3.2 | Table: sorting by Date and Total flips the arrow and re-sorts the page | ☐ | ☐ | ☐ |
| 3.3 | Form: **Preview** shows prices and a total; nothing is saved yet (ask "list today's orders" in another chat: it isn't there) | ☐ | ☐ | ☐ |
| 3.4 | Form: changing a quantity after a preview makes the preview disappear | ☐ | ☐ | ☐ |
| 3.5 | Form: **Place order** shows "Order #N created" | ☐ | ☐ | ☐ |
| 3.6 | Then ask "What did I just order?": the model knows the order number and total (the form's quiet context note) | ☐ | ☐ | ☐ |
| 3.7 | "Show today's orders" lists the new order exactly once | ☐ | ☐ | ☐ |

## 4. Error states

| | Check | CW | CD | GPT |
|---|---|---|---|---|
| 4.1 | "Show orders from customer zzz": the table says **No orders match** | ☐ | ☐ | ☐ |
| 4.2 | "Sales by month for 1999": the chart says **No sales in that period** | ☐ | ☐ | ☐ |
| 4.3 | "Show orders from 2026-02-30 to 2026-03-01" (no such date): a clear error, in the widget in red or from the model, and no crash | ☐ | ☐ | ☐ |
| 4.4 | Form: quantity 0 or no customer keeps **Preview** disabled and says why | ☐ | ☐ | ☐ |
| 4.5 | "Record an order for Data Darbar: 1 Flying Carpet" (unknown product): create_order says what's wrong and saves nothing | ☐ | ☐ | ☐ |
| 4.6 | Turn the network off, click **Next page** or **Preview**, then turn it back on: an error message appears, nothing is retried by itself, and clicking again works | ☐ | ☐ | ☐ |
| 4.7 | Disconnect the connector (or sign out), then ask for orders: the client asks you to sign in again; no data is shown | ☐ | ☐ | ☐ |

## 5. Tenant isolation

Sign in as company **B**'s user (B is on the dedicated database).

| | Check | CW | CD | GPT |
|---|---|---|---|---|
| 5.1 | The table shows only B's orders, never A's customers | ☐ | ☐ | ☐ |
| 5.2 | The chart's totals are B's, and differ from A's | ☐ | ☐ | ☐ |
| 5.3 | The order form lists only B's customers and products | ☐ | ☐ | ☐ |
| 5.4 | An order placed in B's form appears for B and never for A | ☐ | ☐ | ☐ |

## Known client differences (to verify)

These are documented or likely. They aren't confirmed for this server yet: note in `NOTES.md` what you actually see.

- **Claude Desktop caches `ui://` resources** until the app is fully quit and reopened. After a deploy that changes a widget, an old version may still show. *To verify.*
- **ChatGPT may ask you to confirm** a call to a tool that isn't read-only, such as `create_order` from the form's Place order button, before running it. *To verify.*
- **Hosts differ in what `updateModelContext` does**: some show nothing and only tell the model, others may show a note. Check 3.6 tells you whether the model got it. *To verify.*
- **Hosts send different theme variables**: colours and fonts may differ between clients, and the widget falls back to its own light or dark colours where a host sends none. *To verify.*
- **ChatGPT custom connectors must be turned on** in its developer settings before the server can be added. *To verify.*
- **Widget support differs**: if a client shows only text where a widget should be, record it. The text fallback is expected to carry the same answer. *To verify.*
