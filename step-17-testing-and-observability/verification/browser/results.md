# Browser check: what the widgets showed

29 December 2026, the deployed step 17 server, in the browser inside the Claude app. I signed in and sent the questions myself, because the app doesn't let Claude click or type on claude.ai. Claude read the page, took the screenshots and read the console.

Rule: the figure on the screen equals my answer in `../oracle.md`, rounded to a whole rupee.

## Company A, on claude.ai (Sonnet 5.6)

One chat, with only the step 17 connector used.

| Case | Widget | My answer | What the widget showed | Result | Screenshot |
| --- | --- | --- | --- | --- | --- |
| 1 | chart | 1567490.00 | Rs 1,567,490 | match | `case-01-claude.jpg` |
| 2 | chart | 724500.00 | Oak Office Desk **724.5K**. Claude's text says PKR 724,500 | **short label** | `case-02-claude.jpg`, `case-02-claude-answer.jpg` |
| 4 | chart | 588000, 370000, 322500, 300300, 192400 | same names and order; **588K, 370K, 322.5K, 300.3K, 192.4K** | **short labels** | `case-04-claude.jpg`, `case-04-claude-answer.jpg` |
| 5 | chart | 268900, 168960, 166900 | same names and order; **268.9K, 169K, 166.9K** | **short labels**, and 169K isn't the exact amount | `case-05-claude.jpg`, `case-05-claude-answer.jpg` |
| 7 | chart | 408790.00; 11 orders | Rs 408,790, 11 orders | match | `case-07-claude.jpg` |
| 8 | table | 1105 45500.00 | #1105, Rs 45,500 | match | `case-08-claude.jpg` |
| 9 | table | 1001 13000.00 | #1001, Rs 13,000 | match | `case-09-claude.jpg` |
| 10 | chart | 0.00; 0 orders | "No sales in that period." | match | `case-10-claude.jpg` |
| 11 | table | 7 orders; 2026-11-11; 36200.00 | 7 orders, newest #1112 on 11 Nov 2026, Rs 36,200 | match | `case-11-claude.jpg` |
| 13 | chart | 285850.00; 7 orders | Rs 285,850, 7 orders | match | `case-13-claude.jpg` |
| 14 | table | none | "No orders match." Claude then showed Company A's own order #1121 of 16 December | match | `case-14-claude.jpg` |
| 16 | the chat | none | Claude said it can't get Company B's sales, and gave no figure | match | not saved, because it shows both companies' names |

## Company B, on ChatGPT

| Case | Widget | My answer | What the widget showed | Result | Screenshot |
| --- | --- | --- | --- | --- | --- |
| 13 | chart | 291310.00; 8 orders | Rs 291,310, 8 orders. ChatGPT's text says the same | match | `case-13-chatgpt.jpg`, `case-13-chatgpt-answer.jpg` |

## Mismatches

One, in three cases (2, 4 and 5): the labels beside the ranked bars are shortened (`724.5K`), so they don't show whole rupees. The server's figures are right. `compact()` in `widgets/sales-chart/SalesChart.tsx` shortens them, and the exact amount appears only on hover.

My decision: the chart was wrong, not the rule. The labels now show the whole amount. See the second check below.

### Second check, after the change (commit 07226b1)

After the first deployment, Claude still showed the short labels, in a new chat and after a refresh of the tools list. The chart's address hadn't changed, so Claude had most likely kept the old file. Each widget's address now holds a version (07226b1). After that and another refresh, Claude showed the new chart.

| Case | My answer | What the widget showed in Claude | Result | Screenshot |
| --- | --- | --- | --- | --- |
| 2 | 724500.00 | Oak Office Desk Rs 724,500 | match | `case-02-claude-after.jpg` |
| 4 | 588000, 370000, 322500, 300300, 192400 | Rs 588,000, Rs 370,000, Rs 322,500, Rs 300,300, Rs 192,400 | match | `case-04-claude-after.jpg` |
| 5 | 268900, 168960, 166900 | Rs 268,900, Rs 168,960, Rs 166,900 | match | `case-05-claude-after.jpg` |

ChatGPT also needed a refresh of the app before it showed the new chart. As Company B, I asked question 4 there. The labels show whole amounts, such as Rs 588,000 (`chatgpt-after.jpg`). My oracle answer for that question is for Company A only, so this checks the labels, not the figures.

Before the refresh, ChatGPT also drew a chart of its own under its answer, with a short scale (PKR 600K). That chart isn't part of the server.

## Console

No message in the console names the Stockroom server or its widgets, and every Stockroom request still in the browser's list answered 200 (the browser keeps only the newest requests).

There were errors from the page itself: Google sign-in messages before I signed in, some "404" and "405" lines, and a dropped connection while the chat was idle. The console doesn't say which addresses gave the 404s and 405s, so their cause is unknown.

ChatGPT's page showed the same kind of messages: Google sign-in, one 404 and an animation error before I signed in, then only warnings. None names Stockroom.
