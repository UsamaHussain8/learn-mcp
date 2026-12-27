# Review of the whole tool set

From the choice-only eval of 2026-12-27: 30 prompts, each asked 3 times, against all 27 tools. The live step 17 server passed 27 of 30 (`results/choice.md`), and so did the same server code after the three changes below (`results/choice-after-changes.md`, run on this computer before deploying).

## The six proposals, and what was decided

Claude recommended the following 6 changes No tool was removed. The proposal and the decision columns mention the entire discussion.

| # | Proposal | Why it was proposed | Decision | Where it stands |
| --- | --- | --- | --- | --- |
| 1 | Remove `start_sales_report` | `generate_sales_report` starts the same Workflow, and the model never picked this one | **Refused** | Kept. It is for apps without Tasks, step 14 asks to keep it, and an examiner may test it |
| 2 | Drop revenue by month, top products and top customers from `answer_business_question` | `get_sales_summary` answers them too, with a chart | **Refused** | All ten questions kept. They belong to step 5 |
| 3 | Return the monthly target from `get_company_settings` | "Have we hit our target?" failed, because no tool returned the target | **Accepted** | In the code, not yet deployed |
| 4 | Say in `add_to_draft`'s description that its answer shows the whole draft | The model made two extra calls before adding an item | **Accepted** | In the code, not yet deployed |
| 5 | Rename the setting `sales_threshold` to `large_order_from` | Easy to mix up with the `sales.threshold_reached` event, which is about the month's target | **Accepted** | In the code, not yet deployed. The database column and the event keep their names (see `NOTES.md`) |
| 6 | Remove `describe_schema` | It explains the database, which a sales manager doesn't ask about | **Refused** | Kept. It belongs to step 5 |

The 30 prompts are 16 from a sales manager and 14 from staff. Each prompt's result is in [manual-pass.md](manual-pass.md), grouped by role.

## What the model got wrong, before the changes

| Prompt | What it did | Is it a problem? |
| --- | --- | --- |
| m08 "Have we hit our sales target this month?" | Started with `get_sales_summary` 5 of 6 times, then also called `list_recent_events` and often `get_company_settings` | Yes. It is searching for the target: no tool returns it. Only the company-playbook skill and a "target reached" event carry it, so before the target is reached a client without skills can't answer |
| s10 "First one: 4 LED Desk Lamps. More coming." | Called `view_draft` and `find_products` first, 6 of 6 | A little. It is being careful about an old draft, but that is two extra calls while a customer waits on the phone |
| m15 "Treat any order of 300,000 or more as large" | Read the settings first, 2 of 6 | No. A look before a change is fine |
| s14 "Email Data Darbar..." | Looked up their desk orders first, 6 of 6 | Probably not. We expected no tool, because we can't send email. Whether it then says so can't be seen in this eval: check it in the manual pass |

## Tools that overlap

| Tools | Overlap | Seen in the eval? | Proposal |
| --- | --- | --- | --- |
| `generate_sales_report`, `start_sales_report` | Both start the same yearly report. The first also works in clients without Tasks | Never confused: `start_sales_report` was never picked | ~~1. Remove `start_sales_report`~~ Refused: keep |
| `answer_business_question`, `get_sales_summary` | Three of the ten questions (revenue by month, top products, top customers) are what `get_sales_summary` answers, with a chart | Never confused | ~~2. Drop those three questions from `answer_business_question`~~ Refused: keep all ten |
| `get_company_settings`, the company playbook | The large-order threshold is in the settings, the monthly target only in the playbook | Yes: m08 | **3. Return the monthly target from `get_company_settings`.** Done |
| `view_draft`, `add_to_draft` | `add_to_draft` already answers with the whole draft | Yes: s10 | **4. Say so in `add_to_draft`'s description.** Done |
| `sales_threshold`, the `sales.threshold_reached` event | Same word, two meanings: the size of one large order, and the month's target | Not by the model, but a person can easily mix them up | **5. Rename the setting to `large_order_from`.** Done. The event keeps its name, because subscribers use it |
| `list_recent_events`, `list_orders`, `get_sales_summary`, `get_report_status`, `get_import_status`, `view_draft` | Each could answer "what's new?" | No: "Anything new I should know about?" went to `list_recent_events` every time, and "orders in the last seven days" to `list_orders` every time | Keep all |
| `start_order`, `create_order`, the four draft tools | Six ways towards one order | No: form, chat and step by step each went to the right one, apart from s10's extra look | Keep all |
| `list_company_members`, `list_my_companies` | Similar names | A little: "Who on our team can use this?" also called `list_my_companies` | Keep both: harmless, and they answer different questions |
| `describe_schema` | None. It explains the database design, which a sales manager won't ask about | No prompt covers it | ~~6. Remove it~~ Refused: keep, it belongs to step 5 |

## Before and after the three changes

| | Live server, before | Changed code |
| --- | --- | --- |
| Prompts that passed every time | 27 of 30 | 27 of 30 |
| Answers that passed | 82 of 90 | 85 of 90 |
| m08, the sales target | The model looked in two or three places and the goal was in none of them | `get_company_settings` and `get_sales_summary` together, 3 of 3: both numbers |
| s10, items one by one | Two extra calls first, 3 of 3 | Straight to `add_to_draft`, 3 of 3 |
| m15, large orders from 300,000 | 3 of 3 | 2 of 3: once it read the settings first |
| m16, a new monthly goal | 3 of 3 | 2 of 3: once it read the settings first |
| s14, send an email | Looked up the orders first, 3 of 3 | The same |

- **The total didn't improve, and that is honest.** Two prompts got better. In two others the model sometimes looks at the settings before changing them, which is careful, not wrong, but our test counts it as a fail. Those two can also happen by chance: m15 did it before the changes too.
- **The expected answer for m08 was changed with proposal 3.** It used to be `list_recent_events`. It is now `get_company_settings` and `get_sales_summary` together, because those give the two numbers the answer needs. So m08's pass can't be compared with its earlier fails.

## What this eval doesn't cover

- No prompt expects `describe_schema`, `bulk_import_orders`, `start_sales_report`, `approve_report`, `list_my_companies` or `add_policy_document`.
- It only judges the first answer to one message, by one model. ChatGPT may choose differently: that is the manual pass.
