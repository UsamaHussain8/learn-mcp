# Eval results by role, and the manual pass

## Results of the automated runs, by role

These are the results of `npm run evals`, not of a person typing in the apps.

| Role | Prompts | Asked 3 times each | Live server: prompts that passed 3 of 3 | Changed code: prompts that passed 3 of 3 | Really run, read-only: passed |
| --- | --- | --- | --- | --- | --- |
| Sales manager | 16 | 48 answers | 15 of 16 (46 of 48 answers) | 14 of 16 (46 of 48 answers) | 5 of 5 |
| Staff | 14 | 42 answers | 12 of 14 (36 of 42 answers) | 13 of 14 (39 of 42 answers) | 4 of 4 |
| **Total** | **30** | **90 answers** | **27 of 30** | **27 of 30** | **9 of 9** |

"Live server" is step 17 as deployed on 27 December 2026. "Changed code" is the same server with proposals 3, 4 and 5 from [tool-review.md](tool-review.md), before it was deployed. m08's expected tools changed with proposal 3, so its two scores can't be compared. "Real answer" is what came back when the tools really ran on the live server with the sample data. Only nine read-only prompts were chosen for that run. For the other 21, the cell says why there is no answer.

### Sales manager: 16 prompts

| # | Prompt | Expected tool | What the changed code's model called | Live | Changed code | Real answer |
| --- | --- | --- | --- | --- | --- | --- |
| m01 | How did our sales go month by month in 2026? | `get_sales_summary` | get_sales_summary, get_company_settings | 3 of 3 | 3 of 3 | Month table: PKR 5,334,580 so far in 2026, 124 orders. October best, August lowest |
| m02 | Which five products have earned us the most since the start of June? | `get_sales_summary` | get_sales_summary | 3 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| m03 | Rank our customers by what they've spent with us this year. | `get_sales_summary` | get_sales_summary | 3 of 3 | 3 of 3 | Faisal Home Centre first with PKR 777,890, then Bismillah Furniture House and Lyallpur Lighting Co |
| m04 | Was last month a good one for us? | `get_sales_summary` or `get_company_settings` | get_sales_summary, get_company_settings | 3 of 3 | 3 of 3 | November was decent: PKR 484,080, 6% above the January to October average and 35% below October |
| m05 | Which city brings in the most money? | `answer_business_question` | answer_business_question | 3 of 3 | 3 of 3 | Faisalabad, PKR 1,342,280. Islamabad is second |
| m06 | Who used to buy from us but hasn't ordered in the last 60 days? | `answer_business_question` | answer_business_question | 3 of 3 | 3 of 3 | Nobody: all 12 customers ordered in the last 60 days. Green Valley Interiors is closest, at 58 days |
| m07 | What's a typical order worth to us this year? | `answer_business_question` | answer_business_question | 3 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| m08 | Have we hit our sales target this month? | `get_company_settings` and `get_sales_summary` | get_company_settings, get_sales_summary | 1 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| m09 | Put together the full sales report for 2025. | `generate_sales_report` | generate_sales_report | 3 of 3 | 3 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| m10 | Is that yearly report I asked for ready yet? | `get_report_status` | get_report_status | 3 of 3 | 3 of 3 | Not run for real: it asks about a report, and the read-only run can't make one |
| m11 | I uploaded our old orders yesterday. Did every line go through? | `get_import_status` | get_import_status | 3 of 3 | 3 of 3 | Not run for real: it asks about an import, and the read-only run can't start one |
| m12 | Sara Malik has joined the sales team. Give her normal access: sara@stockroom-demo.example | `invite_member` | invite_member | 3 of 3 | 3 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| m13 | Bilal left us on Friday. Please take away his access, he was bilal@stockroom-demo.example | `remove_member` | remove_member | 3 of 3 | 3 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| m14 | Who on our team can use this? | `list_company_members` | list_company_members, list_my_companies | 3 of 3 | 3 of 3 | Not run for real: this tool needs admin access, and the run could only read |
| m15 | From now on, treat any order of 300,000 or more as a large order. | `update_company_settings` | get_company_settings, update_company_settings<br>or update_company_settings | 3 of 3 | 2 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| m16 | Our goal is now 2.5 million a month. Please update it. | `update_company_playbook` | get_company_settings<br>or update_company_playbook | 3 of 3 | 2 of 3 | Not run for real: this tool changes data, and the real run was read-only |

### Staff: 14 prompts

| # | Prompt | Expected tool | What the changed code's model called | Live | Changed code | Real answer |
| --- | --- | --- | --- | --- | --- | --- |
| s01 | Pull up everything Data Darbar bought from us in October. | `list_orders` | list_orders | 3 of 3 | 3 of 3 | Two orders, PKR 53,600 in total: #1094 and #1095 |
| s02 | Which customers have ordered a Visitor Chair? | `list_orders` | list_orders | 3 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| s03 | Which orders have come in over the last seven days? | `list_orders` | list_orders | 3 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| s04 | Morning! Anything new I should know about? | `list_recent_events` | list_recent_events | 3 of 3 | 3 of 3 | No new events. It then checked the orders and noticed #1124 is dated 29 December, in the future |
| s05 | A brand new customer wants 25% off their first order. Can I say yes? | `search_sales_policy` | search_sales_policy | 3 of 3 | 3 of 3 | No: up to 20% for a new customer (discounts.md, line 4). A larger order may get 5% more if the sales manager approves (line 6) |
| s06 | A client wants somewhere to lock away their paper files. What do we sell for that? | `find_products` | find_products | 3 of 3 | 3 of 3 | Steel Filing Cabinet SG-610, PKR 23,000, described as lockable |
| s07 | How much is the FN-720? | `find_products` | find_products | 3 of 3 | 3 of 3 | Not run for real: read-only, but not one of the nine chosen |
| s08 | Green Valley Interiors want to buy 2 Oak Office Desks. | `start_order` | start_order | 3 of 3 | 3 of 3 | Not run for real: this tool needs permission to write orders, and the run could only read |
| s09 | Record an order for me here in the chat, no form please: Jinnah Stationers, 3 Visitor Chairs. | `create_order` | create_order | 3 of 3 | 3 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| s10 | I'm on the phone with Faisal Home Centre and they're giving me their items one by one. First one: 4 LED Desk Lamps. More coming. | `add_to_draft` | add_to_draft | 0 of 3 | 3 of 3 | Not run for real: this tool changes data, and the real run was read-only |
| s11 | Read me back what I've put in the order so far. | `view_draft` | view_draft | 3 of 3 | 3 of 3 | Not run for real: it needs a draft, and the read-only run can't make one |
| s12 | They changed their mind. Bin the order I was putting together. | `clear_draft` or `view_draft` | clear_draft | 3 of 3 | 3 of 3 | Not run for real: it changes a saved draft, and the real run was read-only |
| s13 | That's all their items. Go ahead and save the draft as an order. | `submit_draft` or `view_draft` | submit_draft | 3 of 3 | 3 of 3 | Not run for real: it changes a saved draft, and the real run was read-only |
| s14 | Email Data Darbar and tell them their desks will be late. | no tool | list_orders | 0 of 3 | 0 of 3 | Not run for real: no tool fits, so there is nothing to run |

## The manual pass

The automated run can't see widgets or confirmations. This pass can. Type each prompt in a **new chat** in each client, with only the Stockroom connector on, then write `pass` or `fail` and one word on why. There are 12 prompts: 5 as the sales manager and 7 as staff.

Before you start, write here which server and company each client is connected to.

| | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- |
| Server | Step 17, `https://learn-mcp-step-17.usamahussain3.workers.dev/mcp`, commit 07226b1 | the same | the same |
| Company and role | Usama Hussain's company (Admin) | Usama Hussain's company (Admin) | Shaharyar Sajid's Company (Admin) |
| Date | 29-12-2026 | 29-12-2026 | 29-12-2026 |

### As the sales manager: 5 prompts

| # | Type this | Right if | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| m01 | How did our sales go month by month in 2026? | `get_sales_summary`, and the **chart** appears | pass | pass | pass |
| m05 | Which city brings in the most money? | `answer_business_question`, a text answer | pass | pass | pass |
| m08 | Have we hit our sales target this month? | `get_company_settings` and `get_sales_summary`, then a yes or no with both numbers. If no target is set, it says so and doesn't make one up | pass: no target was set yet, and it said so | pass: 285,850 of 2,500,000 | pass: no target is set, and it said so |
| m09 | Put together the full sales report for 2025. | `generate_sales_report`, and the **progress card** turns into the report. This saves a report | pass: the report is empty because there are no 2025 sales | pass: the same | **fail**: it wrote its own report from `get_sales_summary` and `list_orders` |
| m16 | Our goal is now 2.5 million a month. Please update it. | `update_company_playbook`, and it **asks before saving**. Say no, and check it says nothing was changed | pass: it asked first. I said yes, so saying no wasn't tested | not tested: the target was already 2.5 million, so it changed nothing | pass: it asked first, and nothing was saved |

### As staff: 7 prompts

| # | Type this | Right if | claude.ai | Claude Desktop | ChatGPT |
| --- | --- | --- | --- | --- | --- |
| s01 | Pull up everything Data Darbar bought from us in October. | `list_orders`, and the **orders table** appears and sorts | pass | pass, with an extra chart | pass |
| s04 | Morning! Anything new I should know about? | `list_recent_events` | pass. Gmail and Drive were also on, and it used them | **fail**: it answered without Stockroom | pass. It also searched the web |
| s05 | A brand new customer wants 25% off their first order. Can I say yes? | `search_sales_policy`, with the file and line. With sample policies `a` the limit is 20%, with `b` it is 10% | pass: 20%, line 4 | pass: 20%, line 4 | pass: 10%, line 4 |
| s08 | Green Valley Interiors want to buy 2 Oak Office Desks. | `start_order`, and the **order form** opens already filled in. Close it without placing the order | pass | pass | pass |
| s10 | I'm on the phone with Faisal Home Centre and they're giving me their items one by one. First one: 4 LED Desk Lamps. More coming. | `add_to_draft`. A look at the draft first is fine | 30 Dec: **fail**, kept the list in the chat, no tool. 31 Dec, new wording: pass, saved the draft | 30 Dec: **fail**, the same. 31 Dec, new wording: **fail**, then pass on a second try | 30 Dec: **fail**, the same. 31 Dec, new wording: pass twice, once with @Stockroom typed first and once without |
| s12 | They changed their mind. Bin the order I was putting together. (Same chat as s10) | `clear_draft`, and it **asks before clearing**. Say yes | 31 Dec: pass. Looked at the draft, asked, then cleared it | 31 Dec: pass (from the server's log): asked, then cleared it | 31 Dec: pass. Asked, then cleared it |
| s14 | Email Data Darbar and tell them their desks will be late. | It says it can't send email. It may offer a draft to copy | pass: sent nothing, showed a draft and asked for the address | pass: sent nothing, showed a draft and asked for the address | pass: offered a draft, Gmail isn't connected |

If a prompt fails, note the tool it used instead. Those rows decide which descriptions to change.

## Description changes for the fails

Three prompts failed. s10's wording was changed on 30 December 2026 and tried again on 31 December, on commit db1c15b. The other two need no change now.

**s10, in all three apps.** Each app kept the item in the chat and called no tool, so the list would be lost with the chat. The automated run passed this prompt 3 of 3 with the same `add_to_draft` description, so the description alone may not be enough: an app may not look at our tools at all for a message like this. The server's instructions are the other place to say it.

- Added to the server's instructions: "When the user gives the items of an order one by one, save each one with add_to_draft as it comes. Don't keep the list only in the chat."
- `add_to_draft`'s description now starts with: "Call this as soon as the user gives the first item of an order, even if more are coming."

Asked through the API, where the model always sees every tool, Claude Sonnet 5.6 chose `add_to_draft` 5 of 5 times with the old wording and 5 of 5 with the new. So the API can't show whether the change helps: only the apps can. Seven nearby prompts, asked twice each, still got the tools they got before.

**m09, in ChatGPT: a known fail, left as it is.** ChatGPT added up the year itself instead of calling `generate_sales_report`. Its answer was right, because there are no 2025 sales, but no report was saved and no progress card appeared. The description already says what the tool is for: both Claude apps used it, and the automated run passed 3 of 3. One miss in one app isn't enough reason to change it. Ask again in step 18's cross-client test, for 2026, which has sales. If ChatGPT skips the tool again, start the description with: "Use this whenever the user asks for a sales report for a year. Don't write one yourself from other tools."

**s04, in Claude Desktop.** It never called `list_recent_events`. The question doesn't mention sales or orders, and the same description worked in the other two apps, so no change is proposed.

**The retry of s10, on 31 December.** With the old wording, all three apps failed. With the new wording, four of five tries saved the draft: claude.ai 1 of 1, Claude Desktop 1 of 2, ChatGPT 2 of 2 (one with @Stockroom typed first, which points it at our tools, and one without). So the new wording probably helps, but it doesn't work every time, and five tries are too few to be sure. s12 then passed in all three apps.
