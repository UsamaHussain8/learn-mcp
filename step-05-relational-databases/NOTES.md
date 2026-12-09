# Step 05 notes

Live `/mcp` URL: https://learn-mcp-step-05.usamahussain.workers.dev/mcp

## Where the data lives

Step 5 keeps sign-in and business data apart: **D1** holds who you are, **Neon Postgres** holds the sales. Each has a local or development copy and a deployed copy, so nothing I try while building can damage what is being graded.

| Database | What it holds | Used by | How it is reached |
| --- | --- | --- | --- |
| Neon `Stockroom` project, branch **`dev`** | Sales data I experiment on | `npm run dev`, `npm run db:migrate`, `npm run db:seed` | `DATABASE_URL` in `.dev.vars` |
| Neon `Stockroom` project, branch **`step-05`** | The sales data the live server answers from | The deployed Worker `learn-mcp-step-05` | The `DATABASE_URL` Wrangler secret. I write to it only with `npm run db:migrate:step-05` and `npm run db:seed:step-05`, which read `.dev.vars.step-05` |
| Neon throwaway branches (`test-…`, `step-05-fresh`) | A copy that exists for one run | `npm test`, and the one-off fresh-branch proof below | Made from the empty `production` branch and deleted afterwards |
| D1 `learn-mcp-step-05-auth`, **local** | Accounts and companies I create while testing with `npm run dev` and the MCP Inspector | `wrangler dev` | `npm run db:migrate:local`; IDs with `wrangler d1 execute … --local` |
| D1 `learn-mcp-step-05-auth`, **remote** | The accounts and companies Claude and ChatGPT sign in with | The deployed Worker | `npm run db:migrate:remote`; IDs with `wrangler d1 execute … --remote` |

The branches came from Neon's default `production` branch: `step-05` from `production`, and `dev` from `step-05`. `production` itself holds no business tables, which is why throwaway branches are made from it: every run starts from nothing and has to build the schema from the migrations.

**Why the deployed Worker never points at `dev`.** `dev` is where I break things on purpose: running migrations before they are finished, deleting rows to watch an anomaly, seeding test companies. If the live server read from it, a grader's question in Claude could hit a half-migrated table. `step-05` changes only through the numbered migrations and the seed script, so it stays exactly as submitted. Step 6 will branch from `step-05`, not from `dev`, for the same reason.

**Local and remote D1 are separate.** An account made with `npm run dev` doesn't exist on the deployed server and the other way round, and each has its own company IDs. That's why the seed needs the company ID from the matching D1 (`--local` with `db:seed`, `--remote` with `db:seed:step-05`).

Each git-ignored settings file has one job, so a connection string never sits in a command, the shell history or git:

- `.dev.vars`: what `wrangler dev` hands the local Worker (dev branch, local auth secret).
- `.dev.vars.step-05`: the `step-05` connection string, read only by the `:step-05` scripts.
- `.dev.vars.test`: the Neon API key and project ID that `npm test` needs to create its branch. It's kept out of `.dev.vars` so the local Worker never receives the key.

Migrations in `db/migrations/` run in order and each is recorded once in `schema_migrations`, with a checksum, so an edited old migration is refused.

## From a messy spreadsheet to 3NF

### The starting point: `staging.flat_sales` (migration 0001)

A year (2026) of a small distributor's sales: 208 spreadsheet rows, 124 orders, 12 customers, 14 products, prices in PKR. One row per order line, and every row repeats the customer's name, email and city and the product's name, category and price.

The three anomalies (queries in `db/queries/anomalies.sql`, every change rolled back):

- **Update anomaly.** Data Darbar Stores moved from Lahore to Islamabad. The city sits on 15 rows; only some were changed, so the sheet says both (13 rows Lahore, 2 Islamabad).
- **Insert anomaly.** A new product (Standing Desk, 64,000) can't be recorded until someone orders it: the row needs an `order_id`, and the insert fails on `NOT NULL`.
- **Delete anomaly.** The Teak Conference Table was sold once (order 1017). Delete that order and the product's name, category and price are gone with it.

### 1NF: one value per cell (migration 0002 → `staging.sales_1nf`)

**Rule.** Every cell holds a single value, and every row can be told apart by a key.

**What broke it.** Four rows hold lists in `product_name`, `unit_price` and `quantity`, for example `Oak Office Desk, Ergonomic Mesh Chair | 42000.00, 18500.00 | 2, 2`. Because of them, price and quantity had to be text, so nothing could be summed.

**Fix.** Split each list on `,`, `;` or `/` and pair the pieces by position (`unnest` with several arrays). Price and quantity become `numeric` and `integer`. Key: `(org_id, order_id, product_name)`. 208 rows become **212** order lines.

### 2NF: depend on the whole key (migration 0003 → `orders_2nf`, `products_2nf`, `order_lines_2nf`)

**Rule.** In 1NF, and no non-key column depends on only part of the key.

**What broke it.** With the key `(org_id, order_id, product_name)`:
- `order_date`, `customer_name`, `customer_email` and `customer_city` depend on `order_id` alone, so a three-line order repeats them three times.
- `product_category` depends on `product_name` alone, so every lamp sale repeats "Lighting".
- `unit_price` and `quantity` depend on the whole key (this product on this order), so they stay.

**Fix.** One table per key: orders (key `order_id`), products (key `product_name`), order lines (key `order_id, product_name`).

### 3NF: nothing but the key (migration 0004 → the final tables)

**Rule.** In 2NF, and no non-key column depends on another non-key column.

**What broke it.** In `orders_2nf`, `customer_name` and `customer_city` depend on `customer_email`, which is not the key: they describe the customer, not the order. That transitive dependency is why the sheet could hold two cities for one customer.

**Fix.** Customers get their own table, and an order points at its customer. Each customer's city now exists once. Where the copies disagreed, the migration takes the city from the most recent order, then applies one correction a person made: Data Darbar's November order was typed with the old city out of habit, and the customer confirmed Islamabad. A rule can't know that, so the fix is written down in the migration where anyone can see it.

Categories also get a table. `products_2nf` was already in 3NF (a category is one value per product), but a category is something Stockroom manages: it can exist before any product uses it, and it is spelled once.

### The copy we keep on purpose: `order_items.unit_price`

`order_items.unit_price` repeats a product's price, which 3NF would normally remove. It is kept on purpose because it is a **different fact**: the price this customer paid on this day, not today's catalog price (`products.list_price`). The Oak Office Desk went from 42,000 to 45,500 in July. If order lines read the catalog price, every invoice and revenue figure from before July would silently change. A test checks that the desk's list price is 45,500 while its order lines still show both 42,000 and 45,500.

### Every row belongs to a company

Every table starts with `org_id`, the company from the step 4 token. The sample data belongs to a demo company, `org_demo`. Following book lesson 19.7, the company is part of every key:

- primary keys are `(org_id, customer_id)`, `(org_id, order_id)`, `(org_id, order_id, product_id)` and so on;
- foreign keys include `org_id`, so `order_items (org_id, order_id)` must match an order **of the same company**. Postgres itself refuses a line that points at another company's order (there is a test for exactly that).

Constraints: `NOT NULL` on every column; `CHECK` for non-negative prices, positive quantities, lower-case emails that look like emails, and names that aren't blank; `UNIQUE` per company for customer emails, product names and category names (two companies may both have "Lighting").

The staging tables from each normal form stay in the `staging` schema, so each step can be queried and compared.

### How each anomaly was removed

| Problem in the sheet | Example in the data | Removed by | How |
| --- | --- | --- | --- |
| Several values in one cell | Row 14: `Oak Office Desk, Ergonomic Mesh Chair \| 42000.00, 18500.00 \| 2, 2` | **1NF** (0002) | Each product gets its own order line, with numeric price and quantity. 208 rows become 212 lines, and totals can be added up |
| Update anomaly | Data Darbar Stores: 13 rows say Lahore, 2 say Islamabad | **3NF** (0004) | The city moves to `customers`, one row per customer, so there is one copy to change. The conflict in the old data was settled once, in the migration: most recent order first, then a documented correction to Islamabad, because the customer confirmed the move and the November order was typed with the old city out of habit |
| Insert anomaly | A new product (Standing Desk) can't be stored without inventing an order | **2NF** (0003), finished in 3NF | Products get their own table, keyed by product, so a product exists before anyone orders it. Customers and categories get the same freedom in 3NF |
| Delete anomaly | Deleting order 1017 would erase the Teak Conference Table's price and category | **2NF** (0003) | The product's facts live in `products`. Deleting an order now deletes only its order lines (`ON DELETE CASCADE`), never the product or the customer |
| Repeated facts on every line | "Lighting" on every lamp sale; customer name and email on every line | **2NF** and **3NF** | Each fact is stored once, in the table whose key it depends on |

## ER diagram

```mermaid
erDiagram
    customers ||--o{ orders : places
    orders ||--|{ order_items : contains
    products ||--o{ order_items : "sold as"
    categories ||--o{ products : groups

    customers {
        text org_id PK
        integer customer_id PK
        text name
        text email "UNIQUE per company"
        text city
    }
    categories {
        text org_id PK
        integer category_id PK
        text name "UNIQUE per company"
    }
    products {
        text org_id PK, FK
        integer product_id PK
        integer category_id FK
        text name "UNIQUE per company"
        numeric list_price "today's price"
    }
    orders {
        text org_id PK, FK
        integer order_id PK
        integer customer_id FK
        date order_date
    }
    order_items {
        text org_id PK, FK
        integer order_id PK, FK
        integer product_id PK, FK
        integer quantity "CHECK > 0"
        numeric unit_price "price paid, a copy on purpose"
    }
```

## Seeing the data with your own account

The data belongs to `org_demo`. To copy it into your own company, find your company ID in D1 and run the seed script (it does nothing if your company already has orders):

```
npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "SELECT id, name FROM organization"
npm run db:seed:step-05 -- <your company id>
```

For `npm run dev`, use `--local` and `npm run db:seed -- <id>` instead.

## The read-only tools

None of the tools accepts SQL. Each runs fixed, parameterized queries; `$1` is always the company from the verified token, never a tool argument. All three have `readOnlyHint: true`.

| Tool | What it answers | Whose data |
| --- | --- | --- |
| `describe_schema` | The five tables, their columns, keys and rules, and row counts | Row counts are the caller's company only |
| `answer_business_question` | One of ten named questions: `monthly_revenue`, `top_products`, `top_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `repeat_customers`, `inactive_customers`, `products_never_sold`, `price_changes`. Optional `year`, `limit` (1 to 50) and `inactive_days` | The caller's company only |
| `compare_designs` | One of `customers_per_city`, `revenue_by_city`, `units_by_product`, `total_revenue`, asked of the flat sheet and of the normalized tables, with the differences and the anomalies that cause them | Always the demo company's sample |

**Why `compare_designs` uses the demo company.** `staging.flat_sales` has no `org_id`: it is the sample sheet that migrations 0001 to 0004 turned into the demo company `org_demo`, and nobody's real data. Comparing it with the caller's own tables would compare two different datasets (and a company that never ran the seed has nothing to compare). So both sides are the demo company's: the same facts in two designs. The tool never reads the caller's company or any other company, so the answer is the same for everyone and nothing can leak.

## Proof that the migrations run on a fresh branch

I created a throwaway branch `step-05-fresh` from the empty `production` branch, ran `node scripts/migrate.ts .dev.vars.fresh` twice, then deleted the branch.

First run:

```
applied          0001_flat_sales.sql
applied          0002_first_normal_form.sql
applied          0003_second_normal_form.sql
applied          0004_third_normal_form.sql
Done: 4 migration(s) applied.
```

Second run, which shows each migration is applied only once:

```
already applied  0001_flat_sales.sql
already applied  0002_first_normal_form.sql
already applied  0003_second_normal_form.sql
already applied  0004_third_normal_form.sql
Nothing to apply: the database is up to date.
```

`npm test` repeats this check on every run: it makes its own branch from `production`, applies all four migrations, runs the tests against it and deletes it.

## Design choices and tradeoffs

- **A copy of `unit_price` on purpose.** 3NF would remove it, but the price paid on a day is a different fact from today's list price. Cost: two prices to keep apart, and code must use `order_items.unit_price` for revenue. Benefit: changing a list price never rewrites past invoices (the Oak Office Desk shows 42,000 and 45,500 sold, 45,500 listed).
- **`org_id` in every primary and foreign key.** Keys are longer and every join must match on `org_id`. In return Postgres itself refuses a row that points at another company's row, before any application code runs, and each company can reuse the same customer and product numbers, which is what lets the seed copy IDs as they are. Row-level security comes in step 6; these keys are the first line of defence.
- **Surrogate IDs plus UNIQUE natural keys.** Customers, categories and products have numeric IDs, with `UNIQUE (org_id, email)` and `UNIQUE (org_id, name)` so the same thing can't be entered twice. Orders keep the company's own order number as their key.
- **Staging tables kept.** `staging.flat_sales`, `sales_1nf` and the `_2nf` tables stay in the database, so each normal form can be queried and `compare_designs` has a "before" to compare with. They cost a little space and could be dropped in a later migration.
- **Fixed questions, never SQL from the model.** `answer_business_question` offers ten named, parameterized queries. The model can't ask anything outside the list and has to say so, but it also can't read another company's rows, run a slow or destructive query, or be prompt-injected into SQL. New questions are added in code, with tests.
- **`compare_designs` always reads the demo company.** The flat sheet has no `org_id` and is sample data, not any customer's. So both sides of the comparison are the demo company's, the answer is the same for every caller, and the tool can't leak anything. The tradeoff is that it shows the sample, not your own history.
- **Rewriting the `compare_designs` description.** When I first asked Claude why the spreadsheet showed two cities, it searched Google Drive for the sheet, found nothing and answered in general terms. It only used the tool when I named it. I renamed the tool's title to "Explain the old sales spreadsheet's problems" and rewrote its description: the spreadsheet lives on this server in `staging.flat_sales`, there is nothing to find in Drive, and here are the questions to use it for. After redeploying and reconnecting, Claude called it on its own (`claude-07-update-anomaly-explained.png`). Lesson: a tool's description is a prompt, and it competes with every other connector the user has turned on.
- **Reconnect after a deploy.** Claude and ChatGPT read the tool list and descriptions when they connect, so after a deploy that changes tools I disconnect and reconnect (or start a new chat) before testing.
- **One database connection per tool call.** Each call opens a connection to Neon, runs its queries and closes it. Nothing is kept in the Worker's memory between requests, but every call pays for a new TLS connection to Neon in Singapore. Step 6's Hyperdrive will keep connections warm. Meanwhile I cut round trips: `describe_schema` and the anomaly check each run as a single query.
- **Tests against a real database, with longer timeouts.** The tests run against a real Postgres branch, not a mock, so a wrong SQL statement fails the test. That made them slower than Vitest's 5-second default allows, so `vitest.config.ts` sets 30 s per test and 60 s per hook, and independent tool calls run in parallel. The cost is a Neon API key on the machine that runs the tests.

## Screenshots

All screenshots are in this folder. Claude's are cropped to one question each. ChatGPT's long answers are full-page captures.

| File | What it shows |
| --- | --- |
| `claude.png` | Claude's connectors: **Stockroom MCP Step 05** (`learn-mcp-step-05.usamahussain.workers.dev`) next to the servers for steps 01 to 04 (step 02's is listed as "Usamahussain MCP"), which stay live while they are graded |
| `chatgpt.png` | ChatGPT's personal plugins: **Stockroom MCP Step 05** next to steps 01 to 04 |
| `claude-01-top-five-customers.png` | "Who were my top 5 customers in 2026?": `answer_business_question` ranks Faisal Home Centre first (PKR 777,890, 18 orders). The five spent PKR 2,885,130 together |
| `claude-02-highest-revenue-month.png` | "Which month had the highest revenue?": `monthly_revenue` gives October (PKR 741,150), and Claude compares it with the average (about 444,500) and the median |
| `claude-03-products-multiple-prices.png` | "Which products were sold at more than one price?": `price_changes` lists five products, for example the Oak Office Desk (list 45,500, paid 42,000 and 45,500) |
| `claude-04-explain-sales-schema.png`, `claude-05-explain-sales-schema.png` | "Explain how my sales database is organized": the five tables with my company's row counts (12, 4, 14, 124, 212), how they link, the design choices, and why every key starts with `org_id` |
| `claude-06-list-company-members.png` | `list_company_members`: one member, me, as admin |
| `claude-07-update-anomaly-explained.png` | The two-cities question, without naming the tool, after the description rewrite: Claude calls "Explain the old sales spreadsheet's problems" (`customers_per_city`) and `describe_schema`, and explains the update anomaly (the sheet counts 2 customers in Lahore, the database 1) |
| `claude-08-revenue-by-city.png` | "Compare revenues by city": spreadsheet against database. Four cities differ, spreadsheet minus database: Islamabad −422,220, Lahore +271,020, Faisalabad −32,700, Rawalpindi −18,400. Peshawar, Karachi and Multan match |
| `chatgpt-01-top-five-customers.png` | Top 5 customers in ChatGPT: the same five and the same totals as Claude |
| `chatgpt-02-highest-revenue-month.png` | Highest-revenue month: October, PKR 741,150, 66.7 % above the average of PKR 444,548 |
| `chatgpt-03-products-multiple-prices.png` | Products sold at more than one price: the same five products and prices as Claude |
| `chatgpt-04-schema.png` | The schema explanation: five tables, my row counts, and composite keys for multi-tenancy |
| `chatgpt-05-update-anomaly.png` | The two-cities question, with the Stockroom plugin selected. ChatGPT explains the update anomaly. Its small example table (ORD-101 and so on) is made up for illustration; the real figures come from the tool further down |
| `chatgpt-city-wise-revenue.png` | Revenue by city, spreadsheet against database: the same seven cities and figures as `claude-08-revenue-by-city.png` |
| `chatgpt-list-members.png` | `list_company_members` in ChatGPT: one admin |
| `chatgpt-testing.png` (full page; read it below, split into 13 parts) | The whole first ChatGPT conversation from top to bottom: top customers, best month (with a chart of all twelve months), price changes, and the full schema explanation (keys, constraints, a sample join that filters on `org_id`) |
| `chatgpt-update-anomaly.png` (full page; read it below, split into 5 parts) | The whole second ChatGPT conversation: the two-cities answer with the old and new designs side by side and the tool's customers-per-city comparison, then revenue by city with a chart of the differences and the totals (sheet PKR 5,132,280 against database PKR 5,334,580, because the sheet can't add up the multi-product rows) |
| `chatgpt-split/` (18 files) | The two full-page captures above, cut into screen-sized parts: `chatgpt-testing-part01-top-five-customers.png` to `chatgpt-testing-part13-sample-join-query.png` and `chatgpt-update-anomaly-part01-two-cities-question.png` to `chatgpt-update-anomaly-part05-overall-revenue-totals.png`. They hold nothing new; they exist so a reader can scroll through the conversations below instead of dragging a 15,000-pixel image. The full-page originals stay as the untouched record |

### Why long full-page captures

ChatGPT's answers were long: tables, charts and several sections each. Capturing them screen by screen would have meant a dozen or more overlapping images per conversation, in an order the reader has to reconstruct. A full-page capture (GoFullPage) shows a whole conversation, in order, and took seconds instead of most of an hour. With 16 build steps still ahead, that time adds up.

A 15,000-pixel-tall image is hard to read in an image viewer, though, because the scroll wheel zooms instead of moving down. So each capture is also cut into screen-sized parts in `chatgpt-split/`, at blank lines between messages, cropped to the conversation column and reduced to 128 colours (2.6 MB down to 0.5 MB in total). They are shown below in order, so on GitHub you just scroll down this page.

### ChatGPT conversation 1: top customers, best month, price changes, schema

![ChatGPT conversation 1, part 1](chatgpt-split/chatgpt-testing-part01-top-five-customers.png)
![ChatGPT conversation 1, part 2](chatgpt-split/chatgpt-testing-part02-highest-revenue-month.png)
![ChatGPT conversation 1, part 3](chatgpt-split/chatgpt-testing-part03-monthly-revenue-chart.png)
![ChatGPT conversation 1, part 4](chatgpt-split/chatgpt-testing-part04-products-multiple-prices.png)
![ChatGPT conversation 1, part 5](chatgpt-split/chatgpt-testing-part05-schema-overview-counts.png)
![ChatGPT conversation 1, part 6](chatgpt-split/chatgpt-testing-part06-customers-products-tables.png)
![ChatGPT conversation 1, part 7](chatgpt-split/chatgpt-testing-part07-orders-items-tables.png)
![ChatGPT conversation 1, part 8](chatgpt-split/chatgpt-testing-part08-how-tables-connect.png)
![ChatGPT conversation 1, part 9](chatgpt-split/chatgpt-testing-part09-why-org-id.png)
![ChatGPT conversation 1, part 10](chatgpt-split/chatgpt-testing-part10-composite-keys-explained.png)
![ChatGPT conversation 1, part 11](chatgpt-split/chatgpt-testing-part11-cross-company-link-rejected.png)
![ChatGPT conversation 1, part 12](chatgpt-split/chatgpt-testing-part12-prices-and-constraints.png)
![ChatGPT conversation 1, part 13](chatgpt-split/chatgpt-testing-part13-sample-join-query.png)

### ChatGPT conversation 2: the two cities, and revenue by city

![ChatGPT conversation 2, part 1](chatgpt-split/chatgpt-update-anomaly-part01-two-cities-question.png)
![ChatGPT conversation 2, part 2](chatgpt-split/chatgpt-update-anomaly-part02-old-vs-new-design.png)
![ChatGPT conversation 2, part 3](chatgpt-split/chatgpt-update-anomaly-part03-revenue-by-city.png)
![ChatGPT conversation 2, part 4](chatgpt-split/chatgpt-update-anomaly-part04-city-differences-chart.png)
![ChatGPT conversation 2, part 5](chatgpt-split/chatgpt-update-anomaly-part05-overall-revenue-totals.png)

## Reflection

_What I learned_: I learnt about databases, why they are essential, the terminologies, keys, schemas, normal forms and turning messy spreadsheets to normal forms, especially 3NF. Also learnt about migrations and how to set up databases in Neon which is a serverless database.

_What was hard and how I got past it_: Converting the spreadsheet to 3NF was a bit difficult considering the details. But through repeated cross-questioning with Claude, I got past it. Also how the `npx wrangler` and `db:migrate` commands just translate to Neon database setups particularly multiple branches and the flow was a bit difficult to follow initially.

_What I will learn next on my own_: Next I will learn how to work in a production-ready setup. Like each client request does not open database connections. So I will try to pick up connection pooling and its implementation in Neon and Hyperdrive and row level security.
