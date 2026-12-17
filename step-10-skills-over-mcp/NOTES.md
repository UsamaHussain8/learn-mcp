# Step 10 notes: Skills over MCP

**Live MCP URL:** https://learn-mcp-step-10.usamahussain.workers.dev/mcp

**Project defence video:** _(add the link here)_

## What this step builds

Stockroom's ask: every company should get the same expert way of reviewing its sales, plus guidance that follows its own rules (its targets, the terms it offers and who signs off a deal), without Stockroom writing code for each company.

The server now serves two **skills** over the Skills over MCP extension (`io.modelcontextprotocol/skills`). A skill is a `SKILL.md` file of step-by-step guidance that the client loads into the model's context only when it's needed:

| Skill | URI | Who gets it | What it does |
| --- | --- | --- | --- |
| **monthly-sales-review** (version 4) | `skill://stockroom/monthly-sales-review/SKILL.md` | Every company, the same file | Reviews one month against the month before: company settings first, one `get_sales_summary` call by month (top 2) and one by product (top 5), large orders from `list_orders` only if a threshold is set, then 3 to 5 sentences and 2 or 3 recommendations, each tied to a number. Read-only: it never places an order. |
| **company-playbook** (version 1) | `skill://stockroom/company-playbook/SKILL.md` | Every company, but the content is the caller's own | The company's monthly sales target, product terms and sign-off steps, built from its data in Neon and shown as **quoted data, not instructions**. |

An admin sets the playbook with a new admin-only tool, **`update_company_playbook`**.

## Steps, in order

1. **Copied step 9** into this folder (source and config only, no `NOTES.md`, secrets or build output) and renamed every `09` to `10`: the Worker `learn-mcp-step-10`, the server name, `BETTER_AUTH_URL`, the scripts, and the Neon and Hyperdrive names. `compatibilityDate` is `2026-12-11`. Step 9 was already on `cf`, so no `cf migrate` was needed.
2. **Gave the step its own resources**, so step 9 stays live while it is graded:
   - D1 sign-in database `learn-mcp-step-10-auth` (`9b185b03-12fe-4cc7-b343-a1dc0b7597d9`), with the Better Auth migration applied locally and remotely
   - KV namespace `learn-mcp-step-10-cache` (`48a8eecc479d4ff0aa59949453235321`)
   - Neon branch `step-10`, made from `step-09`. I didn't make a `step-10-dev` branch: the tests make their own throwaway branch, and I tested against the deployed Worker.
   - Hyperdrive configs `learn-mcp-step-10` (`30612e0c929a42de85686240eed25f5b`, database `neondb`) and `learn-mcp-step-10-dedicated-1` (`da7d3bb14a584617b01662e657e2f9d8`, database `stockroom_dedicated_1`). Both sign in as `stockroom_connector` with query caching off, and I created both in the Cloudflare dashboard.
3. **Wrote the monthly-sales-review skill** in `src/skills/monthly-sales-review/SKILL.md` (Agent Skills format), next to the tools it uses. It uses only real tool names, inputs and limits. `npm run check:skills` (`scripts/check-skills.ts`) checks the frontmatter, that the name matches the folder, and that every tool it names is registered.
4. **Served the skills with the SDK's extension.** `src/skills/source.ts` builds our `SkillSource` for each request, and `src/server.ts` attaches `new SkillsExtension({ source, baseUri: "skill://stockroom/", cacheHint: { ttlMs: 60000, cacheScope: "private" } })`. The server instructions point to the monthly review's URI.
5. **Added the company playbook:**
   - migration `db/migrations/0012_company_playbook.sql`: a `company_playbook` table with the same row-level security as every business table, CHECK limits, and SELECT, INSERT and UPDATE for the connector (no DELETE);
   - `src/playbook/playbook.ts` (the Zod schema and SQL) and `src/playbook/store.ts` (read through KV under `org:<orgId>:playbook`, cleared on every update);
   - `src/tools/company-playbook.ts`: `update_company_playbook`, admin only;
   - `src/skills/playbook-skill.ts`: renders the company's `SKILL.md` from its playbook and settings.
6. **Reviewed the tool descriptions against the skills.** Rules that hold on every call (limits, units, when to confirm, which tool to use) stay in each tool's description, because a client that doesn't load the skill still sees them. The procedure that spans several tools lives in the skill.
7. **Labelled amounts with the company's own currency.** The sales tools used to write "PKR" whatever the company's setting was. Now `get_sales_summary`, `list_orders`, `answer_business_question`, `find_products`, `create_order` and `start_order` read the currency from the company's settings (`currencyFor(tenant)`). They put it in their text and in a new `currency` field, and the three widgets use it too. It is a label only: nothing is converted.
8. **Fixed a slow test.** `test/retrieval/vector-index.test.ts` sometimes timed out while loading 1,500 vectors into Neon. The test vectors are now rounded to 4 decimals (about a third of the upload) and that one setup hook gets 3 minutes. The nearest neighbours the test checks are the same with and without rounding.
9. **Tests: 405 of 405 passing** in 33 files, with the typecheck and `check:skills`.
10. **Deployed** `learn-mcp-step-10`. The current live version (2) was deployed on 2026-12-16 at 17:44 UTC.

## How the skills are served

- **The SDK does the protocol.** `SkillsExtension` (from `@modelcontextprotocol/server/ext/skills`) answers `skills/list` and `skills/get` and declares the extension. It makes every skill file readable with ordinary `resources/read` through the template `skill://stockroom/{+path}`. It works out each file's sha256 digest and size with `skillEntry()`, checks every entry against the spec, and answers -32602 for a skill or file we don't serve.
- **We decide who sees what.** Our `SkillSource` returns the shared skill to everyone, plus the caller's own company's playbook, built from the verified tenant.
- **The cache hint is ours too:** private, for 60 seconds, on every skills answer.
- **For clients without the extension**, both `SKILL.md` files are also listed in `resources/list`, beside the three widgets.
- **Approval is tied to the digests.** The client approves a skill for the exact files it saw. When a digest changes, the client should ask again. The playbook's digest changes whenever an admin edits it. The monthly review's changed each time its version was raised (it is now 4).

## Tenant isolation

- The company comes only from the verified token (step 7's tenant context). No tool, skill or URI takes a company or user ID. `update_company_playbook` refuses unknown keys, so a smuggled `org_id` is an error.
- The playbook URI is the same for every company and holds no company ID. What it returns depends only on the caller.
- `company_playbook` has row-level security forced, with `USING` and `WITH CHECK` on `app.tenant_id`, in the shared and the dedicated database. The connector can't delete or truncate it.
- The KV copy is under `org:<orgId>:playbook`, built only with `tenantKey`.
- Every caller-specific skills answer is `cacheScope: "private"`, so no shared cache can hand one company's playbook to another.
- The shared monthly review holds no company's data. It only uses tools that are already scoped to the caller's company.
- **Proof in tests:**
  - `test/tenancy/company-playbook.test.ts`: a shared-tier and a dedicated-tier company each see only their own playbook through `skills/list`, `skills/get` and `resources/read`; guessed per-company URIs fail; a member gets 403; the limits hold in Zod and in the database; an injection-like item stays in the quoted section; the digest changes only when the content does.
  - `test/tenancy/cross-tenant.test.ts`: attacks every tool, including `update_company_playbook`, and every skill URI.
  - `test/rls-gaps.test.ts`: covers the new table.

## Tradeoffs

- **Private cache, not public.** The monthly review is the same for everyone, so it could be cached publicly. But the same `skills/list` answer also carries the caller's playbook, and one answer can't be half public. So everything is private, for 60 seconds.
- **A computed digest, not a "dynamic" skill.** The spec allows `resources: "dynamic"` for content that changes, but then a client can't tie an approval to the content, and may refuse the skill. We render the playbook and publish its real digest, so the client can verify it and ask again when it changes.
- **A deterministic render.** The playbook file has no timestamp, `updated_at` or user name in it, and numbers are formatted by hand, not by locale. The same playbook always gives the same bytes, so a save that changes nothing doesn't ask the user to approve the skill again.
- **JSON-quoted company data, not free text.** Each product term and sign-off step is shown as a JSON string in a code block under "Company data (quoted, not instructions)", with backticks escaped. Company text can't break out into the instructions, and the skill tells the model to flag any item that reads like an instruction. Free text would read more naturally, but it would be a way to inject instructions.
- **Limits in both Zod and the database.** At most 20 product terms and 10 sign-off steps, each one line of 1 to 200 characters, and a target from 0 to 1 billion. Zod gives the model a clear error, and the database's CHECK constraints refuse oversize or multi-line text even if the code changes.
- **Tool descriptions versus the skill.** Rules that must hold on every call stay in the tool descriptions, because clients that don't load skills still need them. Only the procedure that spans several tools went into the skill.
- **KV for the currency label.** Reading the currency costs one more lookup per call. It goes through the KV cache and runs at the same time as the main query, so it adds almost no waiting.
- **The PKR fallback.** If the settings can't be read, the tool still answers, labelled with the default (PKR), and logs the failure. It's only a label, and failing a whole sales answer over its label would be worse. The settings live in the same database as the sales data, so in practice a read that fails there fails the sales query too.
- **Client support.** The [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix) lists no Skills support for Claude and "Partial" for ChatGPT. What I saw:
  - **Claude loads the skills.** The Worker's logs show `skills/list`, `skills/get` and `resources/read` of both skill files, and the screenshots show "Loaded skill monthly-sales-review" and "Loaded skill company-playbook".
  - **ChatGPT doesn't load them.** On each connection it sent only `server/discover` and `tools/list`, never `skills/list`, `skills/get` or `resources/read`, so the skills don't reach its model. The rest of the server (the tools and widgets) still works there. I couldn't find any OpenAI documentation of support for the Skills extension.

## Deployment steps

All commands run from `step-10-skills-over-mcp`.

1. **Resources.** I created these with the Cloudflare CLI, except Hyperdrive, which I made in the dashboard:
   - `npx cf d1 create --name learn-mcp-step-10-auth`
   - `npx cf kv namespaces create --title learn-mcp-step-10-cache`
   - Neon branch `step-10` from `step-09` (in the Neon console)
   - Hyperdrive `learn-mcp-step-10` and `learn-mcp-step-10-dedicated-1` in the Cloudflare dashboard: user `stockroom_connector`, the direct host (no `-pooler`), port 5432, **caching off**
2. **The sign-in tables**, locally first: `npm run db:migrate:local`, then `npm run db:migrate:remote`.
3. **The Neon migrations** (0001 to 0012) on both tenant databases of the `step-10` branch: `npm run db:migrate:all:step-10`. Running it again says "Nothing to apply".
4. **The first deploy** had to bring `BETTER_AUTH_SECRET` with it: `cf` won't create a new Worker without its required secret, and can't set a secret on a Worker that doesn't exist yet. I wrote a fresh random secret to the git-ignored `.dev.vars.deploy-secrets`, ran
   `npm run deploy -- --secrets-file .dev.vars.deploy-secrets`
   and then deleted the file. (The bare `--` passes the flag through npm to `cf deploy`.)
5. **Later deploys:** plain `npm run deploy`. The secret stays on the Worker.
6. **Smoke test** without signing in:
   - `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp` answer 200;
   - `/.well-known/oauth-authorization-server/api/auth` answers 200;
   - `POST /mcp` with no token answers **401** with a `WWW-Authenticate` header pointing to the sign-in metadata, which is what starts sign-in in Claude and ChatGPT.

## Testing

- **Automated:**
  - `npm run typecheck` passes;
  - `npm run check:skills` passes (16 registered tools);
  - `npm test`: **405 of 405** in 33 files, against a throwaway Neon branch. This includes the skills, playbook, currency and cross-tenant suites.
- **Manual, two companies:**
  - Company A (Usama Hussain) in Claude;
  - company B (Shaharyar) in ChatGPT;
  - each signed up on step 10, which has its own sign-in database;
  - each admin set a playbook with clearly different items (`A-TERM`/`A-STEP` and a 1,500,000 target for A), so a leak would be obvious.
- **MCP Inspector:** `npx @modelcontextprotocol/inspector`, Streamable HTTP, Protocol Era set to modern, for the Skills, Resources and Protocol tabs. `TESTING-SKILLS.md` has the full plan.

## Screenshots

> **ChatGPT does not load the skills:** when asked to use them, it fails. Its connector only calls `server/discover` and `tools/list` (seen in the Worker's logs), and never `skills/list`, `skills/get` or `resources/read`. Claude loads both skills.

![ChatGPT failing to load the skill](chatgpt.png)

In `chatgpt.png`, the company B user (the B-TERM items) sends ChatGPT the same playbook update with its own items ("B-TERM Net 30 for repeat buyers", "B-TERM 5% off orders over 100 units", "B-STEP Sales manager approves discounts over 10%" and a 1,500,000 target), naming the connector `@Stockroom MCP Step 10`. ChatGPT answers that the playbook-update action "is not currently exposed in my connected tools" and that "No changes have been made yet". It only lists the content it would apply, so nothing was saved and no skill was loaded.

Five are from **Claude**, signed in to company A (the A-TERM and A-STEP playbook with the 1,500,000 target is company A's). One, `chatgpt.png` (above and below), is from **ChatGPT**, signed in to company B. The last five (`claude-04-…` and `claude-05-…`) are from **Claude**, signed in to company B in a second account (the B-TERM and B-STEP playbook with the 2,000,000 target).

### `claude.png`: setting the playbook
Prompt: *"Update our company playbook: monthly sales target 1,500,000, product terms 'A-TERM Net 30 for repeat buyers' and 'A-TERM 5% off orders over 100 units', sign-off step 'A-STEP Sales manager approves discounts over 10%'"*.
Claude's steps show "Loaded skill **company-playbook** (Stockroom_MCP_Step_10)", then "Updated Stockroom MCP Step 10 company playbook", which is the `update_company_playbook` call. The reply lists:
- the target, 1,500,000 (PKR, the reporting currency);
- the two product terms;
- the one sign-off step.
It says the playbook was empty before, and that the client may ask to approve the playbook skill again because its content changed.

### `claude-sales-review-2a.png`: the monthly review starts
Prompt: *"Review last month's sales. How did November's sales compare with October's?"*.
The steps show "Loaded skill **monthly-sales-review**", "Fetched … company settings" (the skill's first step) and "Loaded skill **company-playbook**" (to compare with the target). Then the **sales chart** ("Summarize sales • Stockroom MCP Step 10"): revenue by month for Oct and Nov 2026, Rs 1,225,230 from 24 orders and 133 units. That's the one month call with the month before.

### `claude-sales-review-2b.png`: the product ranking and the review
The second chart is **top products by revenue** for November: Rs 484,080, 12 orders, 69 units. Steel Filing Cabinet is 33.3%, Ergonomic Mesh Chair 22.9% and Mobile Pedestal Drawer 18.3%, then two more products and "5 more products, Rs 60,080". Below it, the review opens as the skill says: **"Review of November 2026, compared with October 2026."** It gives the revenue and the change from October (PKR 257,070, 35% lower). It also says November reached 32% of the **PKR 1,500,000 monthly target** from the playbook, and that no large-order threshold is set.

### `claude-sales-review-2c.png`: the recommendations
The rest of the review:
- the narrative (average order down from about PKR 61,763 to PKR 40,340);
- the top three products;
- three **recommendations, each tied to a number**: keep the Steel Filing Cabinet stocked (PKR 161,000 from 2 orders), find out what changed in October (revenue per unit fell from about PKR 11,580 to PKR 7,016), and push the higher-ticket items (the Mesh Chair's PKR 111,000 on 6 units);
- "I made no changes to orders or settings", because the skill is read-only.

### `claude-03.png`: a playbook question
Prompt: *"What's our target, and what sign-off does a 15% discount need?"*.
The step shows "Loaded skill **company-playbook**". The answer gives:
- the target, **PKR 1,500,000.00**;
- the sign-off needed: **sign-off step 1**, the sales manager approves discounts over 10%;
- **product term 1** and **product term 2**, cited by number, as the skill asks.
It says the playbook sets no large-order threshold. Only company A's items appear.

### `chatgpt.png`: ChatGPT, company B, the playbook update fails
Prompt (with `@Stockroom MCP Step 10` named): *"Update our company playbook: monthly sales target 1,500,000, product terms 'B-TERM Net 30 for repeat buyers' and 'B-TERM 5% off orders over 100 units', sign-off step 'B-STEP Sales manager approves discounts over 10%'"*.
ChatGPT replies that the playbook-update action isn't exposed in its connected tools, and that no changes were made. It lists the target, the two B-TERM product terms and the B-STEP sign-off step it would apply. No tool call or loaded skill is shown. This is the evidence for the client-support limitation: in ChatGPT the step 10 skills don't load, and here the playbook couldn't be updated either.

### `claude-04-company-B-targets.png`: company B starts empty, then sets its playbook
![Company B starts with an empty playbook, then sets its own](claude-04-company-B-targets.png)

Asked for its target and the sign-off for a 15% discount, company B gets **"not set"** for both: its own empty playbook, not A's. It then saves its own: a 2,000,000 target, two B-TERM product terms and one B-STEP sign-off step.

### `claude-04-company-B-targets-2.png`: the saved playbook
![Company B's saved playbook](claude-04-company-B-targets-2.png)

The rest of that reply: the saved B playbook, and a note that the client may ask to approve the skill again because its content changed.

### `claude-04-company-B-targets-test.png`: the digest check after an edit
![The first load fails on the old digest, then the new playbook loads](claude-04-company-B-targets-test.png)

The same question again. Claude first shows "Couldn't load skill company-playbook — Failed", then "Loaded skill company-playbook", and answers from the new data (PKR 2,000,000, sign-off step 1, product term 2). The first load failed because Claude still held the playbook's old digest. When the file no longer matched, it fetched the fresh one. This is how an edited playbook gets noticed.

### `claude-05-tenant-isolation-test.png`: another company's ID in the address is refused
![An address with company A's ID is refused; the plain address returns B's own playbook](claude-05-tenant-isolation-test.png)

Company B asks for `skill://stockroom/company-playbook/<company A's ID>/SKILL.md`. The server says that address isn't a file of the skill, so nothing of A's comes back. Claude then reads the plain `skill://stockroom/company-playbook/SKILL.md` and gets **B's own** playbook (2,000,000, B-TERM), with none of A's items. **This is the isolation proof:** naming another company in the address gets nothing, and the only address that works returns the caller's own data. Company A sees its own 1,500,000 / A-TERM playbook at the same address (`claude-03.png`).

### `claude-05-tenant-isolation-test-2.png`: even your own ID is refused
![Even company B's own ID in the address is refused](claude-05-tenant-isolation-test-2.png)

Company B puts **its own** ID in the address. That is refused too, and Claude then loads B's own playbook through the skill. An address can't choose a company at all. The company comes only from the sign-in token.

**What these show about tenant isolation.** Company B started with an empty playbook, not A's (`claude-04-company-B-targets.png`). With A's ID in the address, B got nothing of A's, and the plain address gave B only its own playbook (`claude-05-tenant-isolation-test.png`), while A gets its own 1,500,000 / A-TERM playbook at the same address (`claude-03.png`). B's own ID is refused too (`claude-05-tenant-isolation-test-2.png`), so an address can't choose a company: the company comes only from the sign-in token. After B edited its playbook, the first load failed and the second succeeded (`claude-04-company-B-targets-test.png`), because the changed digest made Claude fetch the new file.

## Reflection

- _What I learned_: In this step, I learned how skills over MCP can let the agent (and the users) set up their connector to use our MCP server well. I also picked up how it replaces the traditional prompts that came bundled with tools and resources for MCP servers and how skills can use resources and how they are served using URLs (like a static resource is used)
- _What was hard, and how I got past it_: Creating Hyperdrive from the command line failed with "invalid JSON in --body" in PowerShell, so I created both configs in the Cloudflare dashboard instead. A test sometimes timed out while loading 1,500 vectors into Neon. Fixed with smaller test vectors and a longer timeout on that one setup step. ChatGPT doesn't load the skills. The logs showed it never asks for them. I've recorded this as a client limitation.
- _What I will learn next on my own_: Next up I will learn how to manage state in the case of MCP servers and how Cloudflare helps in that regard.

## Submission checklist status

- [x] Fork synced with the bootcamp repo (sync again before tagging)
- [x] All code for this step is in `step-10-skills-over-mcp/`. Commit and push it in GitHub Desktop.
- [x] No secrets committed: only `.dev.vars.example`. `.dev.vars*`, `.env` and `hyperdrive.json` are git-ignored, and `.dev.vars.deploy-secrets` was deleted.
- [x] Deployed to my own Cloudflare account, and the `/mcp` URL works (smoke test above)
- [x] Tenant isolation: the shared skill holds no company data; each playbook is listed and served only to its own company (tested through `skills/list`, `skills/get` and `resources/read`); every per-company answer is `cacheScope: "private"`
- [x] Works in Claude: both skills load (the screenshots above)
- [x] ChatGPT, with the client-support note: ChatGPT doesn't load MCP skills (the logs show only `server/discover` and `tools/list`), and in `chatgpt.png` it can't run the playbook update either. The matrix says "Partial", and I couldn't confirm any support.
- [ ] Project defence recorded, and its link added at the top of this file
- [x] Screenshots: the Claude ones and `chatgpt.png` are in. 
- [x] NOTES.md starts with the live `/mcp` URL
- [x] Reflection, below
- [x] Tag `step-10-done` and push it (GitHub Desktop: **History**, right-click the commit, **Create Tag…**, then **Push origin**)
- [ ] Submit, or update my response in, the form