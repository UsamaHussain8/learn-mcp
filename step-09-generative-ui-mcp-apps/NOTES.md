# Step 09 notes: generative UI with MCP Apps

**Live MCP URL:** https://learn-mcp-step-09.usamahussain.workers.dev/mcp

## What this step builds

Stockroom's ask: its customers want to see their sales, not read them, so the chat should show a real table, a chart or a form when that suits the question better than a paragraph.

The server now ships three React widgets as MCP Apps resources, and the model picks one at run time from what the user asks:

| Widget | Shown by | When the model uses it |
| --- | --- | --- |
| **Orders table** (`ui://stockroom/orders-table.html`) | `list_orders` | Specific orders: "show my orders from March", "who bought the Oak Office Desk?" |
| **Sales chart** (`ui://stockroom/sales-chart.html`) | `get_sales_summary` | Totals, trends and rankings: "how did sales go month by month?", "biggest customers" |
| **Order form** (`ui://stockroom/order-form.html`) | `start_order` (new) | Placing an order: "I want to place an order" |

`start_order` is a new **read-only** tool. It returns the company's customers and products (up to 200 each) so the form can offer them, and it saves nothing. The form itself then calls `create_order` through the host: a priced preview first, then the same arguments with `confirmed: true`.

Clients without MCP Apps still work: every tool returns the same text and `structuredContent` as before.

## Steps, in order

1. **Copied step 8** into this folder and renamed every `08` to `09`: the Worker name, the server name, `BETTER_AUTH_URL`, the scripts.
2. **Gave the step its own resources**, so step 8 stays live while it is graded:
   - KV namespace `learn-mcp-step-09-cache` (`46986efa00c14575b3c8efb7a2e03902`)
   - D1 sign-in database `learn-mcp-step-09-auth` (`243b6cb4-51b1-4d69-a5f0-326084a1f138`), with the Better Auth migration applied locally and remotely
   - Neon branches `step-09` and `step-09-dev`, with all 11 migrations up to date on both
   - Hyperdrive configs `learn-mcp-step-09` and `learn-mcp-step-09-dedicated-1`, both with query caching off
3. **Moved from Wrangler to the Cloudflare CLI (`cf` 1.1.0):**
   - `npx cf migrate` turned `wrangler.jsonc` into a typed `cloudflare.config.ts`, keeping every comment. Its one follow-up item, the D1 `migrations_dir`, became `--dir migrations` on `cf d1 migrations apply`.
   - The step builds with Cloudflare's Vite plugin 2.0 (`vite.config.ts`). The `zod/v4 → zod` alias moved into `vite.config.ts` and `vitest.config.ts`. Wrangler is uninstalled and `wrangler.jsonc` is deleted.
   - `BETTER_AUTH_SECRET` is declared in the config with `bindings.secret()`, so the types know it and a deploy refuses to go out without it.
   - `compatibilityDate` is `2026-12-10`, the day the step was created.
   - Tests use `@cloudflare/vitest-plugin` with `config: true`, and types come from `npx cf workers types` into `.cloudflare/types`.
   - `cf` commands used: `cf migrate`, `cf kv namespaces create`, `cf d1 create`, `cf d1 migrations apply <id> --dir migrations [--local]`, `cf d1 query <id> --sql`, `cf workers types`, `cf build`, `cf dev`, `cf deploy`, `cf workers secrets list`.
4. **Set up the widget build:**
   - `widgets/` holds one folder per widget (`orders-table`, `sales-chart`, `order-form`) and `shared/`: the `useStockroomApp` hook, `theme.css` and the PKR and date helpers.
   - `scripts/build-widgets.ts` calls Vite's `build()` once per widget with React and `vite-plugin-singlefile`, and writes one self-contained file per widget to `dist-widgets/` (git-ignored). It fails if a file still loads an outside script or stylesheet.
   - `src/widgets/resources.ts` imports each file as text and registers it as `ui://stockroom/<name>.html` with the MCP Apps mime type `text/html;profile=mcp-app`.
   - Each widget is about 450 KB, almost all of it React and the MCP Apps SDK.
   - `dev`, `test`, `build` and `deploy` all build the widgets first.
5. **Orders table on `list_orders`:** sort by date or total, a **Next page** button that asks for the next page through the host, "X to Y of Z matching orders", PKR and Pakistan dates, and loading, empty and error states.
6. **Sales chart on `get_sales_summary`:** plain SVG, no chart library. Months show as columns, oldest first; products and customers as ranked bars with their share. A totals strip (revenue, orders, units) sits above it, and screen readers get a summary and a hidden table of the numbers.
7. **Order form via `start_order`:** pick a customer and products (no product twice, quantity 1 to 10,000), **Preview**, then **Place order**. Any edit after a preview clears it, so you can only confirm what you saw.
8. **Routing descriptions:** each tool's description says when to use it, when to use its sibling instead, and what the user sees. `answer_business_question`, `find_products` and `create_order` point to the widget tools where they overlap. A test checks the key phrases stay.
9. **Payload guard:** hosts cut off tool results at roughly 150,000 characters, so every list result stays under 130 KB. `list_orders` clips long names instead of dropping rows (dropping rows would break the paging cursor), and `start_order` refuses to go over.
10. **Tests: 370 of 370 passing** in 30 files, including the cross-tenant suite, which now also attacks `start_order` and checks that the three widget resources are the same harmless code for every company.
11. **Deployed** `learn-mcp-step-09`. Smoke test without signing in: the sign-in metadata answers 200, and `/mcp` answers 401 with a pointer to it, which is what starts sign-in in Claude and ChatGPT.
12. **Seeded two companies** with the sample sales (12 customers, 14 products, 124 orders each):
    - **Usama Hussain's company**, used in Claude, on the **shared** database.
    - **Saeed Ahmad's company**, used in ChatGPT, on the **dedicated** database (`HYPERDRIVE_DEDICATED_1`).

## How the hosts show a widget

This is the same standard MCP Apps code (`@modelcontextprotocol/ext-apps`) in Claude and ChatGPT. There are no client-specific calls such as `window.openai`.

1. **The tool points at a widget.** `list_orders`, `get_sales_summary` and `start_order` each carry `_meta.ui.resourceUri`, for example `ui://stockroom/orders-table.html`.
2. **The host fetches the widget** with `resources/read` and gets one HTML file of type `text/html;profile=mcp-app`.
3. **The host renders it in a sandboxed iframe** with a deny-by-default Content Security Policy. The widget can't load scripts, styles or data from anywhere, which is why each one is built as a single file with everything inlined, and why its resource asks for no extra domains.
4. **The host passes the tool call in.** The widget receives the model's arguments (`toolinput`) and the result (`toolresult`) and draws from `structuredContent`. The host also sends its theme and colours, which the widget applies with `useHostStyles`.
5. **The widget calls back through the host.** "Next page" and "Preview / Place order" use `app.callServerTool(...)`. The host sends an ordinary `tools/call` to `/mcp` **with the user's own sign-in token**, and the server works out the company and role from that token, exactly as for a call the model makes. The widget never holds a token or a company ID, so it can't reach another company.
6. **The widget tells the model what happened.** After an order is placed, the form calls `app.updateModelContext(...)` with the order number, customer and total, so the model knows without a visible chat message.
7. **Hosts without MCP Apps** ignore the widget link and use the tool's text content, which carries the same answer.

**Differences I saw between the clients** (all in light theme):

- **Colours come from the host.** The same chart and button are **dark grey in Claude** and **blue in ChatGPT**, because each host sends its own colour variables.
- **The label above the widget differs.** Claude shows the tool's title and the connector ("List orders • Stockroom MCP Step 09", marked Custom). ChatGPT shows "Opened List orders".
- **Calling the server.** In ChatGPT I named the connector in the message (`@Stockroom MCP Step 09`). In Claude the model picked the tool by itself.
- **Model reply under the widget.** Claude wrote a short summary under each widget. ChatGPT also wrote one, and for the chart added its own monthly breakdown.

Documented differences I haven't confirmed in these screenshots: Claude Desktop keeps a cached copy of a widget until the app is fully quit and reopened, and ChatGPT may ask the user to confirm a call to a tool that isn't read-only (here `create_order` from the Place order button).

## Set up and test this step on your own machine

For someone who has cloned this fork. Use **your own** Cloudflare and Neon accounts: every ID, host, password and URL below is a placeholder. Commands are for Windows PowerShell and run from the step folder. Where bash differs, it says so.

### 1. What you need

- **Node.js 22.18 or later.** `package.json` asks for `>=22.18`; Node 24 LTS is what this was built with. Check with `node --version`.
- **A Cloudflare account** (the free plan is enough) and **a Neon account** (the free plan is enough; Neon has pgvector, which migration 0009 turns on).
- **Git** or GitHub Desktop, to clone the fork.
- **Claude** (web or Desktop) and **ChatGPT** with custom connectors turned on in its developer settings, to test the widgets.

### 2. Install and sign in to Cloudflare

```powershell
cd step-09-generative-ui-mcp-apps
npm install
npx cf auth login      # opens your browser; cf keeps its own sign-in
npx cf auth whoami     # check it says your account
```

`npm install` brings `cf`, Vite and the local Workers runtime, about 300 MB. Then put **your** account ID in `accountId` in `cloudflare.config.ts`, and your own workers.dev address in `BETTER_AUTH_URL` (`https://learn-mcp-step-09.<your-subdomain>.workers.dev`).

### 3. Create your own resources

**Neon.** In one Neon project:

1. Create two branches: `step-09` (what the deployed Worker uses) and `step-09-dev` (for `npm run dev`).
2. On each branch, create a second database named `stockroom_dedicated_1` (Neon console: **Databases → New database**). It is the dedicated tenant's database.
3. After the migrations in section 5, give the connector role a password, once per branch, in Neon's SQL editor:
   `ALTER ROLE stockroom_connector WITH LOGIN PASSWORD '<a long random password>';`
   Migration 0005 creates the role with no password, because migrations are committed.

**KV and D1.** Create them, then copy each ID the command prints into `cloudflare.config.ts` (`TENANT_CACHE` and `DB`):

```powershell
npx cf kv namespaces create --title learn-mcp-step-09-cache
npx cf d1 create --name learn-mcp-step-09-auth
```

Put the same D1 ID in the `db:migrate:local` and `db:migrate:remote` scripts in `package.json`, then apply the sign-in tables, locally first:

```powershell
npm run db:migrate:local
npm run db:migrate:remote
```

**Hyperdrive.** Two configs, both with **query caching off**, and both signing in as `stockroom_connector` on the `step-09` branch: `learn-mcp-step-09` for the `neondb` database and `learn-mcp-step-09-dedicated-1` for `stockroom_dedicated_1`. The request holds a password, so write it to a file named `hyperdrive.json` (git-ignored), run it yourself, then delete the file:

```json
{
  "name": "learn-mcp-step-09",
  "origin": {
    "scheme": "postgres",
    "host": "<your-step-09-host>.neon.tech",
    "port": 5432,
    "database": "neondb",
    "user": "stockroom_connector",
    "password": "<the connector password>"
  },
  "caching": { "disabled": true }
}
```

```powershell
# Windows PowerShell 5.1 strips the double quotes inside an argument it hands to a program,
# so escape them first (PowerShell 7 doesn't need the -replace):
npx cf hyperdrive create --body ((Get-Content hyperdrive.json -Raw) -replace '"', '\"')
# bash: npx cf hyperdrive create --body "$(cat hyperdrive.json)"
Remove-Item hyperdrive.json
```

Repeat with `"name": "learn-mcp-step-09-dedicated-1"` and `"database": "stockroom_dedicated_1"`, then put both IDs in `cloudflare.config.ts` (`HYPERDRIVE` and `HYPERDRIVE_DEDICATED_1`).

Use the host without `-pooler` (a direct connection). Write the password as it really is: if you copied it out of a connection string, decode it, for example `%21` back to `!`.

### 4. The local files that hold secrets

All of these are git-ignored; never commit them. `.dev.vars.example` explains each one. Their shapes:

| File | Used by | What goes in it |
| --- | --- | --- |
| `.dev.vars` | `npm run dev` (given to the local Worker) | `BETTER_AUTH_SECRET=<random, 32+ characters>` and `BETTER_AUTH_URL=http://localhost:8787` |
| `.env` | `cf` itself during `npm run dev` | `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE=postgresql://stockroom_connector:<password>@<dev-host>.neon.tech/neondb?sslmode=verify-full` and the same with `_HYPERDRIVE_DEDICATED_1` and `/stockroom_dedicated_1` (the `step-09-dev` branch, connector role) |
| `.dev.vars.step-09-dev` | `db:migrate:all:dev`, `db:seed:dev`, `tenant:set-tier:dev`, `embed:dev` | `OWNER_DATABASE_URL=postgresql://neondb_owner:<password>@<dev-host>.neon.tech/neondb?sslmode=verify-full` and `OWNER_DATABASE_URL_HYPERDRIVE_DEDICATED_1=…/stockroom_dedicated_1?sslmode=verify-full` |
| `.dev.vars.step-09` | the `:step-09` versions of the same scripts | the same two owner strings for the `step-09` branch |
| `.dev.vars.test` | `npm test` | `NEON_API_KEY=<key>` and `NEON_PROJECT_ID=<id>` (recommended), or `TEST_DATABASE_ADMIN_URL=` for a local Postgres that has pgvector |
| `.dev.vars.workers-ai` | `embed:dev`, `embed:step-09` | `WORKERS_AI_ACCOUNT_ID=<account ID>` and `WORKERS_AI_API_TOKEN=<token with Workers AI read and edit only>`. Never name it `CLOUDFLARE_API_TOKEN`, or `cf` would use it. |

Make a secret with `npx auth secret`, or in PowerShell:

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
```

### 5. Migrate the Neon databases

Runs all 11 migrations on both tenant databases of each branch, as the owner. Running them again is safe: it says "Nothing to apply" when they are up to date.

```powershell
npm run db:migrate:all:dev
npm run db:migrate:all:step-09
```

### 6. Run it locally

```powershell
npm run build:widgets   # dist-widgets/orders-table.html, sales-chart.html, order-form.html
npm run dev             # builds the widgets too, then serves http://localhost:8787/mcp
```

Try `/mcp` with the MCP Inspector (`npx @modelcontextprotocol/inspector`, transport Streamable HTTP, URL `http://localhost:8787/mcp`). It needs sign-in: without a token, `/mcp` answers 401, and the Inspector should walk you through the OAuth sign-in. Sign up, then call `list_orders`, `get_sales_summary` and `start_order`. Before seeding (section 9) they return no data.

### 7. Automated checks

```powershell
npm run typecheck           # cf workers types, then tsc for the Worker and for widgets/
npm test                    # builds the widgets, then runs the whole suite in the Workers runtime
npm run eval:retrieval:ci   # the retrieval question set, with the test embedder (what CI runs)
```

`npm test` needs `.dev.vars.test`. With the Neon option, it makes a throwaway branch for each run and deletes it afterwards. Neon's free plan allows **10 branches per project**, so keep one free, or the run stops with "branches limit exceeded". Expect about 6 minutes for the full suite.

### 8. Deploy

The **first** deploy has to bring `BETTER_AUTH_SECRET` with it, because `cf` can't set a secret on a Worker that doesn't exist yet. Run these yourself, so the value never appears in a chat:

```powershell
$s = [Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 })); "BETTER_AUTH_SECRET=$s" | Set-Content -Encoding ascii .dev.vars.deploy-secrets; Remove-Variable s
npx cf deploy --secrets-file .dev.vars.deploy-secrets
Remove-Item .dev.vars.deploy-secrets
```

After that, `npm run deploy` is enough. To change the secret later, run `npx cf workers secrets update BETTER_AUTH_SECRET` and paste the value at its prompt. To check it's set (names only): `npx cf workers secrets list --worker learn-mcp-step-09`.

### 9. Make two companies and load their data

1. Connect `https://learn-mcp-step-09.<your-subdomain>.workers.dev/mcp` as a custom connector in Claude, and sign up as one user. A company is created with the account.
2. Connect the same URL in ChatGPT and sign up as a **different** user. If you use the same browser, clear that site's cookies first (or use a private window); otherwise the second client quietly reuses the first user's sign-in.
3. List the companies:

   ```powershell
   npx cf d1 query <your-D1-ID> --sql "SELECT id, name FROM organization"
   ```

4. Move the company you want on the dedicated tier **before** loading its data, because seeding writes to whichever database the company is on at that moment:

   ```powershell
   npm run tenant:set-tier:step-09 -- <dedicated-company-ID> dedicated HYPERDRIVE_DEDICATED_1
   ```

5. Load the sample sales into both companies, then policy set a into the shared one and set b into the dedicated one:

   ```powershell
   npm run db:seed:step-09 -- <shared-company-ID>
   npm run db:seed:step-09 -- <dedicated-company-ID>
   npm run embed:step-09 -- <shared-company-ID> a
   npm run embed:step-09 -- <dedicated-company-ID> b
   ```

### 10. Test it in Claude and ChatGPT

In each client, use a fresh chat for each prompt:

- **Table:** "Show me my orders from March 2026." The orders table appears; sort by Date or Total, and try **Next page** if there's more than one page.
- **Chart:** "How did sales go month by month this year?" A column chart appears, with revenue, orders and units above it.
- **Form:** "I want to place an order." Pick a customer and a product, click **Preview** (nothing is saved yet), then **Place order**. You should see "Order #N created".
- **Isolation:** in the other client (the other company), ask "Show me my orders from" this month. The order you just placed must **not** be there.

If something goes wrong:

- **A widget shows an old version in Claude Desktop:** fully quit the app, not just the window, and reopen it.
- **`npm test` stops with "branches limit exceeded":** delete an old Neon branch you no longer need.
- **`cf hyperdrive create` rejects the body as invalid JSON:** use the `-replace` version in section 3 in Windows PowerShell 5.1.
- **Hyperdrive can't sign in:** check the password is decoded (`%21` is `!`) and that the host is the direct one, without `-pooler`.
- **Both clients show the same company:** the second sign-up reused the first user's cookie. Disconnect, clear the site's cookies, and sign up again.


## Screenshots

| File | Client and company | Prompt | What it shows | Checklist item |
| --- | --- | --- | --- | --- |
| `claude.png` | Claude, Usama Hussain's company | "Show me my orders from March 2026" | The **orders table** rendered in the chat: 11 orders, #1013 to #1023, sorted by date (newest first), with city, lines, units and totals in Rs, and "11 of 11 matching orders". | A React widget renders in **Claude** |
| `claude-02-sales-chart.png` | Claude, Usama Hussain's company | "How did sales go month by month this year?" | The **sales chart**: "Revenue by month", Rs 5,334,580 from 124 orders and 707 units, one column per month from Jan to Dec 2026, in Claude's grey. | The chart widget works in Claude |
| `claude-03-order-placement.png` | Claude, Usama Hussain's company | "I want to place an order." | The **order form** with Ahmed Traders (Karachi) and 1 × Steel Filing Cabinet at Rs 23,000, and the **preview** ("Preview, not saved yet", total Rs 23,000) with the Place order button. | The widget calls `create_order` through the host (preview) |
| `claude-04-order-confirmed.png` | Claude, Usama Hussain's company | (the same form, after Place order) | **"Order #1125 created** for Ahmed Traders on 16 Dec 2026, total Rs 23,000", with Start another order. | The confirm call went through the host and saved the order |
| `claude-05-new-order-company-A.png` | Claude, Usama Hussain's company | "show me orders from Dec 2026" | The table now has **8 December orders**, including the new **#1125 Ahmed Traders, Rs 23,000** (highlighted). The model noticed #1125 wasn't in its earlier December figures and recognised it as the order placed through the form. | The order was saved once, in this company |
| `chatgpt.png` | ChatGPT, Saeed Ahmad's company | "@Stockroom MCP Step 09 show me my orders for March 2026" | The **orders table** in ChatGPT: the same 11 March orders, #1013 to #1023. Both companies were seeded from the same sample data, so their March orders match. | A React widget renders in **ChatGPT** |
| `chatgpt-02-sales-chart.png` | ChatGPT, Saeed Ahmad's company | "How did sales go month by month this year?" | The **sales chart** in ChatGPT's blue: the same totals (Rs 5,334,580, 124 orders, 707 units), with ChatGPT's own write-up underneath. | The chart widget works in ChatGPT |
| `chatgpt-03-order-approval.png` | ChatGPT, Saeed Ahmad's company | "I want to place an order" (form) | The **order form** with Jinnah Stationers (Rawalpindi), 4 × A4 Copy Paper Ream and 3 × Gel Pen Box of 12, and the **preview**: total Rs 8,740 (7 units). | The widget calls `create_order` through the host in ChatGPT |
| `chatgpt-04-order-placed.png` | ChatGPT, Saeed Ahmad's company | (the same form, after Place order) | **"Order #1125 created** for Jinnah Stationers on 16 Dec 2026, total Rs 8,740". | The confirm call works in ChatGPT |
| `chatgpt-05-company-A-new-order-not-visible.png` | ChatGPT, Saeed Ahmad's company | "show me my orders from Dec 2026" | Taken **after** Claude placed #1125: only **7 December orders**, #1118 to #1124, total Rs 285,850. Ahmed Traders' #1125 from the other company **is not there**. | **Tenant isolation:** one company's new order never appears for the other |

**What the two order numbers prove.** Both companies got an order **#1125**, for different customers. Order numbers are counted per company, and each company's 1125th order went into its own database: Usama Hussain's on the shared database, Saeed Ahmad's on the dedicated one. Together with `chatgpt-05`, this shows the widgets and the calls they make stay inside the signed-in company. The 370 automated tests, including the cross-tenant attacks on every tool, back this up.

## Problems I hit and how I got past them

- **PowerShell stripped the quotes from JSON** passed to a `--body` argument, so the request arrived broken. Fixed by quoting it for PowerShell, or using the command's own flags instead of a raw JSON body.
- **A `!` in a database password** had to be written as `%21` in the connection string, or the URL wouldn't parse.
- **Neon's 10-branch limit:** every `npm test` run makes a throwaway Neon branch, and the project was full. I deleted `step-06-dev` to free a slot, keeping every graded step's branch.
- **The first deploy refused to go out** without `BETTER_AUTH_SECRET`, and `cf` can't set a secret on a Worker that doesn't exist yet. I deployed once with `npx cf deploy --secrets-file <file>` from a git-ignored file holding a fresh random secret, then deleted the file. Later deploys keep the secret..

## Submission checklist status

- [x] Fork synced with the bootcamp repo (done before this step; sync again before tagging)
- [x] All code for this step is in `step-09-generative-ui-mcp-apps/`. Commit and push it in GitHub Desktop.
- [x] No secrets committed: only `.dev.vars.example`. `.env`, `.dev.vars.*` and `hyperdrive.json` are git-ignored.
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works (smoke test above, and the screenshots)
- [x] Tenant isolation: each company sees only its own orders in the widgets (`chatgpt-05`), and every call a widget makes goes through `/mcp` with the user's token, so the server re-checks the company each time (370 tests, including cross-tenant)
- [x] Works in Claude (`claude.png` and `claude-02` to `claude-05`)
- [x] Works in ChatGPT (`chatgpt.png` and `chatgpt-02` to `chatgpt-05`)
- [x] Screenshots `claude.png` and `chatgpt.png` show a React widget rendering in the chat
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection, below
- [x] Tag `step-09-done` and push it (GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submit, or update my response in, the form

## Reflection

- What I learned: I learnt how widgets interact with hosts and how MCP apps can be used to display and render widgets on the actual Claude and ChatGPT interfaces.
- What was hard, and how I got past it: I tried to use commands and powershell to deploy the database directly to Cloudflare Hyperdrive PostgreSQL but the syntax issues caused a lot of problems. I circumvented that by directly changing the settings of Hyperdrive PostgreSQL in Cloudflare dashboard.
- What I will learn next on my own: Next I will learn how to deliver Skills over MCP and how hosts and connectors can access skills. 
