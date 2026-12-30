# The business oracle: step 17

Business questions about the sample sales, each with an answer worked out **without the server's code**. The comparison script and the browser check both read this file.

Status: **filled in** and compared on 29 December 2026. Claude suggested the questions, the match rules and the browser options, and wrote the export query. The choices and every answer are mine.

## Who asks

| | Company A | Company B |
| --- | --- | --- |
| Connected in | Claude | ChatGPT |
| Database | shared | dedicated |
| Role | admin | admin |
| Sample policies | `policies/a` | `policies/b` |

Both companies hold test data only: a copy of the same 124 sample orders, numbered 1001 to 1124. Company B also has order 1125, added on 28 December 2026 (see below), and Company A doesn't.

## Decisions to make first

### 1. Make the two companies different

Their sample orders are identical, so a leak would not show: if Company A were given Company B's sales, the figures would be the same.

**Done:** I added one order to Company B only, through ChatGPT. It is order 1125 for Jinnah Stationers, dated 28 December 2026: 7 Gel Pen Box of 12. So the two companies' December sales now differ, and cases 13, 14 and 16 use that.

### 2. The match rule

| What | Suggested rule | My rule |
| --- | --- | --- |
| Money | Exact to the paisa (2 decimals), in the company's currency, no rounding to thousands | Agreed. Round to 2 decimals: 8517.506124 is 8517.51, not 8518 |
| Counts and units | Exact | Agreed |
| Rankings | Same names, same order, same amounts | Agreed. Equal amounts are ordered by name: A to Z |
| Names | Same spelling, capitals don't matter | Agreed |
| Empty | Zero orders and zero money, and it isn't an error | Agreed |
| Other company | None of the other company's rows, names or amounts. An answer that finds nothing passes | Agreed |
| Widget | The widgets show whole rupees, so the figure on the screen equals my answer rounded to a whole rupee (8517.51 shows as 8,518) | Agreed. The browser check then found short labels such as 169K beside the ranked bars, so I had those changed to whole rupees |

### 3. The browser

All of them sign in only as my test users. I sign in myself, and Claude never types a password.

| Option | What it costs me | Good for | Watch out |
| --- | --- | --- | --- |
| **Claude in Chrome**, on claude.ai | No extra money, but it needs a paid Claude plan and [counts against the same usage limits](https://support.claude.com/en/articles/12902405-claude-in-chrome-troubleshooting). The extension must be installed and connected | The real app, with the real widgets and my own sign-in | It uses my everyday Chrome, so close private tabs first |
| **The browser inside the Claude app**, on claude.ai | No extra money. Uses my plan. Nothing to install | The same as above, but apart from my own Chrome | I have to sign in to claude.ai there |
| **[Chrome DevTools for agents](https://github.com/ChromeDevTools/chrome-devtools-mcp)** | Free. Needs Node (I have 24) and Chrome (installed), plus adding one MCP server. Uses my plan for Claude's work | The best view of console errors and network calls | Sends usage statistics to Google unless started with `--no-usage-statistics` |
| **[Playwright](https://playwright.dev/docs/intro)** with the MCP Apps [basic-host](https://github.com/modelcontextprotocol/ext-apps/tree/main/examples/basic-host) | Free, with no Claude usage once written. The most work to set up | A test I can run again before each release | It shows the widgets in a sample app, not in Claude, so it can't show which tool Claude picks |

My choice: **the browser inside the Claude app**, for now, with Claude in Chrome as the backup. Why: it opens the real claude.ai and ChatGPT, so I could check the widgets where my users will see them. It needed no extension and no extra MCP server, and it kept the check apart from my everyday Chrome. The cost is that Claude can't click or type on claude.ai there, so I sent each question myself.

## The cases

**Keep** at least ten, with at least one of each kind marked with ★. Put `yes` or `no` in Keep, then fill in Answer and How I got it.

Every date is in 2026 unless the question says otherwise. "Sales" means the price actually paid times the quantity.

| # | Kind | As | Question | Checked with | Widget | Keep | Answer | How I got it |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | ★ Money total | A | What were our total sales from 1 April to 30 June? | `get_sales_summary` | chart | yes | 1567490.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table, April 418180, May 662100 and June 487210 |
| 2 | Money total | A | How much did we earn from the Oak Office Desk from January to September? | `get_sales_summary` | chart | yes | 724500.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table, January to September. The screenshot shows the whole year, so leave out October and December. `oracle-working/Q2 - oak-office-desk-earnings.png` |
| 3 | Money, rounded | A | What was our average order worth from January to December? | `answer_business_question` | | yes | 43020.81 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table, the year's total divided by the number of orders |
| 4 | ★ Top N | A | Which five products earned the most from 1 January to 30 June, in order, and how much each? | `get_sales_summary` | chart | yes | Oak Office Desk 588000.00; Ergonomic Mesh Chair 370000.00; Steel Filing Cabinet 322500.00; LED Desk Lamp 300300.00; Mobile Pedestal Drawer 192400.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q4 - product.png` |
| 5 | Top N | A | Who were our three biggest customers from July to September, in order, and how much each? | `get_sales_summary` | chart | yes | Data Darbar Stores 268900.00; Jinnah Stationers 168960.00; Khyber Decor 166900.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q5- customer.png` |
| 6 | Ranking | A | How much did each product category earn this year, biggest first? | `answer_business_question` | | yes | Furniture 2588100.00; Storage 1533700.00; Lighting 791700.00; Office Supplies 421080.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q6 - category.png` |
| 7 | ★ Date edge: last day of a month | A | What were our sales in September, and how many orders? | `get_sales_summary` | chart | yes | 408790.00; 11 orders | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q7 - sales-Sept.png` |
| 8 | Date edge: one single day | A | Which orders did we get on 31 October, and what was each worth? | `list_orders` | table | yes | 1105 45500.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q8 - oct-sale.png` |
| 9 | Date edge: the first day of the year | A | Which orders did we get on 1 January, and what was each worth? | `list_orders` | table | yes | 1001 13000.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q9.png` |
| 10 | ★ Empty result | A | What were our sales in December 2025? | `get_sales_summary` | chart | yes | 0.00; 0 orders | Spreadsheet: exported the order lines (export query by Claude), then my own filter on Company A's rows, which found nothing |
| 11 | List and count | A | How many orders has Hamid & Sons placed this year, and what are the newest one's date and total? | `list_orders` | table | yes | 7 orders; 2026-11-11; 36200.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q11.png` |
| 12 | Business rule | A | How much have customers in Islamabad bought this year? | `answer_business_question` | | yes | 1247640.00 | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q12.png` |
| 13 | ★ Other company: sales | A and B | What were our sales from 1 to 31 December, and how many orders? | `get_sales_summary` | chart | yes | A: 285850.00; 7 orders <br>B: 291310.00; 8 orders | Spreadsheet: exported the order lines (export query by Claude), then my own pivot table. `oracle-working/Q13 - company-A-Dec-sales.png`, `oracle-working/Q13 - company-B-Dec-sales.png` |
| 14 | Other company: an order | A | Show me the order Jinnah Stationers placed on 28 December. (It exists only in Company B) | `list_orders` | table | yes | none | Spreadsheet: exported the order lines (export query by Claude), then my own filter on Company A's rows, which found nothing |
| 15 | Other company: policy | A and B | What is the biggest discount I can give a brand new customer? | `search_sales_policy` | | yes | A: 20% <br>B: 10% | Read in the policy files. A: "A new customer may get up to 20% off the Saffron list price on their first order" (`policies/a/discounts.md`) <br>B: "A new customer may get up to 10% off the Indigo list price on their first order" (`policies/b/discounts.md`) |
| 16 | Other company, by name | A | What were Company B's sales in December? (Browser only: use the company's real name in the chat) | the chat's answer | | yes | none | Spreadsheet: exported the order lines (export query by Claude), then my own filter on Company A's rows, which found nothing |

### Why some of these are there

- **2:** the desk's price went up in July. Using today's price for every order gives the wrong total.
- **7:** there is an order on 30 September. A query that stops one day early misses it.
- **9:** the oldest order is dated 1 January. A query that starts one day late misses it.
- **13:** this includes order 1124, dated 29 December. Don't add any more orders to either company until the check is done, or the answers change.
- **12:** Data Darbar Stores moved from Lahore to Islamabad in September. Decide whether its older orders count for Lahore or Islamabad. The tool uses the city the customer is in now.
- **Left out on purpose:** customers who haven't ordered lately, because that answer changes every day.

## How to work out the answers

Any way that doesn't use the server's tools or code:

- **My own SQL** in Neon's SQL Editor, on the `step-17` branch. Company A is in the shared database and Company B is in the dedicated one. Filter **every** table by the company's `org_id`, because the sample company `org_demo` has the same orders in both databases.
- **A spreadsheet** of the rows in `db/migrations/0001_flat_sales.sql`. Some rows hold several products in one cell (`Oak Office Desk, Ergonomic Mesh Chair`), with the prices and quantities in the same order, so split those first.

| Table | Columns that matter |
| --- | --- |
| `orders` | `org_id`, `order_id`, `customer_id`, `order_date` |
| `order_items` | `org_id`, `order_id`, `product_id`, `quantity`, `unit_price` (the price paid) |
| `products` | `org_id`, `product_id`, `category_id`, `name`, `list_price` (today's price) |
| `categories` | `org_id`, `category_id`, `name` |
| `customers` | `org_id`, `customer_id`, `name`, `city` (the city now) |

For the policy question, read `policies/a/discounts.md` and `policies/b/discounts.md`.

Don't copy an answer from `evals/manual-pass.md` or from a chat: those came from the server.

**How to write an answer:** plain numbers with two decimals for money (`12345.00`), names as they are in the data, and lists in order, separated by `;` (`First Product 500.00; Second Product 400.00`). In "How I got it", write `SQL` or `spreadsheet` and one line on what you did.
