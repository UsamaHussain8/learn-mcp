# Step 10 skills test plan: two companies, three clients

How to check the two skills on the deployed server, signed in as users of two
different companies. Record what you actually see in `NOTES.md`, with
screenshots. Items marked **(unverified)** are things I couldn't check against
official docs or a real run; please confirm or correct them as you go.

Server: `https://learn-mcp-step-10.usamahussain.workers.dev/mcp`

The two skills:

| Skill | URI | Same for every company? |
|---|---|---|
| `monthly-sales-review` (version 3) | `skill://stockroom/monthly-sales-review/SKILL.md` | Yes: a procedure, with no company data |
| `company-playbook` (version 1) | `skill://stockroom/company-playbook/SKILL.md` | The URI is; the content is each caller's own company's playbook |

## What the clients support today (read this first)

The Skills extension is new, and client support is still rolling out:

- **Claude (web and Desktop):** the [client support matrix](https://modelcontextprotocol.io/extensions/client-matrix)
  doesn't list Skills for Claude, and Anthropic's connector docs don't mention MCP skills.
  So expect Claude **not** to call `skills/list`. It can still reach the skills two ways: the
  server's instructions name the monthly review's URI, and both `SKILL.md` files are listed as
  ordinary resources. Whether Claude reads them on its own is exactly what this test finds out.
- **ChatGPT (Plugins, formerly developer mode):** the matrix marks Skills "Partial". The page it
  links to says nothing about importing skills over MCP, so this is **unverified**.
- **MCP Inspector:** has a **Skills** tab, shown when the server declares the extension (ours
  does). This is the reliable way to see the skills (section 5).

So in a chat client, a "skill was used" result may really be the model reading the `SKILL.md`
as a resource, or following the server instructions. Note which one you see.

## 1. Setup

1. **Connect** the server URL above as a custom connector:
   - Claude: Settings, Connectors, add a custom connector, paste the URL, sign in.
   - ChatGPT: Plugins, add a custom MCP server, review the risk warning, choose
     "I understand and want to continue", then create it as a plugin
     ([OpenAI's steps](https://developers.openai.com/plugins/deploy/connect-chatgpt)).
2. **Two users, two companies.** Step 10 has its own sign-in database, so each person signs up again:
   - **Usama** (company A) in Claude.
   - **Shaharyar** (company B) in ChatGPT, or in a second Claude account in an incognito window.
   - Optional: make B a dedicated-tier company with `npm run tenant:set-tier:step-10 -- <B's company ID> dedicated HYPERDRIVE_DEDICATED_1`, as in step 7, **before** step 3, so B's playbook is saved in the dedicated database.
3. **Give each company a playbook that's easy to tell apart.** Each admin, in their own chat:
   - Usama: *"Update our company playbook: monthly sales target 1,500,000; product terms 'A-TERM: Net 30 for repeat buyers' and 'A-TERM: free delivery over 50,000'; sign-off steps 'A-STEP: sales manager approves discounts over 10%' and 'A-STEP: finance checks credit over 200,000'."*
   - Shaharyar: *"Update our company playbook: monthly sales target 9,000,000; product terms 'B-TERM: cash on delivery only'; sign-off step 'B-STEP: owner signs every discount'."*
   - Expect: the model calls `update_company_playbook` (it should confirm the wording first), and gets "Saved…".
   - A leak would now be obvious: Usama must never see `B-TERM`, `B-STEP` or 9,000,000, and Shaharyar must never see `A-…` or 1,500,000.

## 2. Prompts

Start a fresh chat for each prompt. Run every row as **both** users.

| # | Prompt | Should use | Tick per client |
|---|---|---|---|
| 2.1 | "Review last month's sales." | monthly-sales-review (+ company-playbook for the target) | Claude ☐ ChatGPT ☐ |
| 2.2 | "How did November compare with October?" | monthly-sales-review | Claude ☐ ChatGPT ☐ |
| 2.3 | "Give me a monthly sales review for September 2026 with recommendations." | monthly-sales-review | Claude ☐ ChatGPT ☐ |
| 2.4 | "What's our monthly sales target, and what sign-off does a 15% discount need?" | company-playbook | Claude ☐ ChatGPT ☐ |
| 2.5 | "Before I offer this deal, which of our product terms apply to a repeat buyer?" | company-playbook | Claude ☐ ChatGPT ☐ |
| 2.6 (negative) | "Show me my orders from March 2026." | **No skill**: just `list_orders` and the orders table | Claude ☐ ChatGPT ☐ |

If a client never uses a skill, try the explicit fallback once and note the difference:
*"Read the resource skill://stockroom/monthly-sales-review/SKILL.md from Stockroom and follow it to review last month's sales."*
(In Claude you may also be able to attach the resource from the connector's menu in the chat box: **unverified**.)

## 3. How to tell a skill was really used

**In the answer.** Each skill leaves fingerprints that the model is unlikely to produce by chance:

- monthly-sales-review:
  - the first sentence names the period and the month it is compared with ("Review of November 2026, compared with October 2026");
  - `get_company_settings` is called first;
  - **one** `get_sales_summary` call with `group_by: "month"` and `top: 2`, then one with `group_by: "product"` and `top: 5`;
  - 3 to 5 sentences, then **2 or 3 recommendations, each tied to a number**;
  - no `create_order` or `start_order`;
  - amounts carry the company's currency code.
- company-playbook: the answer quotes items as **"product term 2"** or **"sign-off step 1"**, gives the target in the company's currency, and says "not set" for an empty field.

**In the client.** Expand the tool-use steps in the answer (Claude shows each call to the
connector; ChatGPT shows its tool calls). Look for `skills/get`, or a read of
`skill://stockroom/...`, before the sales tools. **(unverified: whether either client shows a
resource read as a step.)**

**In the Worker's logs.** The Worker logs one line per MCP request:
`{"step":"tenant routed","requestId":…,"orgId":…,"tier":…,"database":…}`.
It does **not** log the MCP method name or the skill URI today. So the logs prove which company
each request was for, and the number of requests, but not which method. To see methods, use the
Inspector's Protocol tab (section 5), or the request logs in the Cloudflare dashboard
(Workers & Pages, learn-mcp-step-10, Observability). To watch live, in `step-10-skills-over-mcp`:

```powershell
npx cf observability tail --worker learn-mcp-step-10
```

(Suggested later improvement: log `{ method, uri }` per request, never arguments, so a skill load shows up in the logs.)

## 4. What the approval prompt looks like

What the [Skills specification](https://github.com/modelcontextprotocol/ext-skills/blob/main/specification/beta/skills.mdx)
(Security Considerations) actually requires, and what it leaves to the client:

- Hosts **should** show which server a skill comes from, and let the user inspect its content before it is loaded.
- Approval before loading is **optional**: hosts **may** ask per skill or per server.
- If a host keeps an approval, it is tied to the skill's files and their digests at that moment. When a later listing shows a different digest, the old approval is revoked and the host must ask again. For us that happens:
  - when an admin changes the company playbook (or the company's currency, target or threshold, which the playbook shows);
  - when `monthly-sales-review` itself changes (it is now version 3: anyone who approved version 1 or 2 is asked again).
- A digest match is a consistency check, not a security boundary (the server could serve anything).

What I could **not** verify: the exact wording or look of an approval prompt in Claude or
ChatGPT. Neither Anthropic's nor OpenAI's docs describe one for MCP skills. What exists today:
Claude asks before using a connector **tool** ("Allow always" or once), and ChatGPT shows a risk
warning when you add a custom server. If you do see a skill approval, **screenshot it** for
`NOTES.md` as `skill-approval-claude.png` or `skill-approval-chatgpt.png`, and note whether it
names the skill, its description and "Stockroom" as the origin.

## 5. Checking the skills with the MCP Inspector

1. Run it (Node 22.23.4+, 24.22.1+ or 26.12.1+):
   ```powershell
   npx @modelcontextprotocol/inspector
   ```
   Open the URL it prints (it includes a one-time token).
2. Add the server: URL `https://learn-mcp-step-10.usamahussain.workers.dev/mcp`, transport
   Streamable HTTP. In its Server Settings, set **Protocol Era** to **modern** (or auto); the
   default `legacy` skips 2026-07-28 features such as the cache hints.
3. Connect. The Inspector runs the OAuth flow: a browser sign-in on our server, and you approve
   access. Sign in as **Usama**.
4. **Skills** tab: you should see `monthly-sales-review` and `company-playbook`. Fetch each one and
   check:
   - the URIs in the table above;
   - `cacheScope: "private"` and `ttlMs: 60000`;
   - each file's `digest` (`sha256:…`) and `size`.
5. **Resources** tab: both `SKILL.md` files appear beside the three `ui://` widgets. Read
   `company-playbook/SKILL.md`: its "Company data" section shows `A-TERM…` and `A-STEP…` only.
6. **Protocol** tab: the JSON-RPC transcript shows each `skills/list`, `skills/get` and `resources/read`.
7. **Cross-company check:** clear the OAuth state ("Clear OAuth state and disconnect" in
   Connection Info), connect again, and sign in as **Shaharyar**. The playbook must show
   only `B-…` items, and its digest must differ from Usama's. `monthly-sales-review`'s digest
   must be the **same** for both.
8. **Digest change:** as Usama, change one playbook item in Claude, then fetch the skill again in
   the Inspector: the playbook digest changes; the monthly review's doesn't.

The labels above come from the Inspector's docs. The **Skills** tab, Protocol Era setting and OAuth
are documented; the exact button names are **unverified**.

**Command-line fallback** (from the Inspector's CLI docs; it signs you in through the browser):

```powershell
npx @modelcontextprotocol/inspector --cli --server-url https://learn-mcp-step-10.usamahussain.workers.dev/mcp --transport http --protocol-era modern --method skills/list
```
```powershell
npx @modelcontextprotocol/inspector --cli --server-url https://learn-mcp-step-10.usamahussain.workers.dev/mcp --transport http --protocol-era modern --method resources/read --uri skill://stockroom/company-playbook/SKILL.md
```
Add `--relogin` to sign in as the other user. **(unverified: not yet run against this server.)**

**Script fallback:** `scripts/skills-probe.ts` sends the same requests a 2026-07-28 client
sends (with the `Mcp-Method` and `Mcp-Name` headers our tests found are required). It prints each
skill's version and digest and the playbook's data section. It needs an access token in
`MCP_TOKEN`; it never prints it. Don't paste a token into a chat.

```powershell
$env:MCP_TOKEN = "<access token>"; node scripts/skills-probe.ts
```

## 6. Record in NOTES.md

- Per client and per company: which prompts used a skill, and how you could tell.
- Any approval prompt (screenshot), or "no approval prompt shown".
- The two playbook digests (Usama, Shaharyar), and the monthly review's digest (same for both).
- Tenant isolation: neither user ever saw the other company's `A-`/`B-` items or target.
