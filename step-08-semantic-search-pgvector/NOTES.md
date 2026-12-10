# Step 08 notes: search by meaning with pgvector

**Live MCP URL:** https://learn-mcp-step-08.usamahussain.workers.dev/mcp

**Project defence video:** _add the link here_

## Retrieval results

Measured with `npm run eval:retrieval` on the question set in `evals/retrieval.json`: 12 policy questions, six per company. Each company has five questions its policies answer and one off-topic question.

| Run | Model | Threshold | Found in the top three | Correct abstentions |
| --- | --- | --- | --- | --- |
| Real model (my PC) | `@cf/baai/bge-m3` | **0.50** | **10 of 10** | **2 of 2** |
| CI | `test-lexicon-v1` (test embedder) | 0.30 | 9 of 10 | 2 of 2 |

**The threshold I chose for bge-m3 is 0.50.** The sweep showed that every threshold from 0.43 to 0.61 gets all 12 questions right, and it suggested 0.52, the middle of that range. 0.50 sits well inside it, so I kept it. Twelve questions can't tell 0.50 and 0.52 apart.

**The test embedder's threshold stays at 0.30.** Its sweep suggested 0.20, which scores 12 of 12. But at 0.20, an off-topic question in the tests ("Which football team won the league?") got answered instead of abstaining. Two off-topic questions are too few to tune a threshold on alone, so the CI baseline records 9 of 10 at 0.30.

**Search by words beside search by meaning.** Out of the product searches in the same file, these were right:

| Method (bge-m3) | 3 code questions (`LT-210`, `SG-620`, `FN-720`) | 4 meaning questions (one must abstain) |
| --- | --- | --- |
| Meaning only | 1 | 4 |
| Words only | 3 | 2 |
| Hybrid (both, merged by rank) | **3** | **4** |

Hybrid search found every code and lost none of the meaning questions, so `find_products` uses it. The test embedder showed the same pattern: meaning 0 of 3 codes, hybrid 3 of 3.

## What this step added

- **Migration 0009** enables pgvector and creates `policy_documents` and `policy_passages`, with an `embedding vector(1024)` and its model name on each passage. It also adds `description`, `description_embedding` and its model to `products`. The new tables get row-level security exactly like step 6: forced, with `USING` and `WITH CHECK` on `app.tenant_id`, no TRUNCATE, and only the grants the connector needs.
- **Migration 0010** gives every sample product a code (SKU) such as `FN-720`, and clears old product embeddings so they are made again with the code in them.
- **Migration 0011** adds an HNSW index on `policy_passages.embedding`, using `vector_cosine_ops`.
- **`src/retrieval/`**:
  - `embed.ts`: bge-m3 through the AI binding, failing loudly unless every vector has 1,024 numbers, plus a deterministic test embedder.
  - `split.ts`: one passage per numbered rule, with a limit of 8,000 characters and 40 rules per document.
  - `store.ts`: loads passages and product embeddings.
  - `search.ts`: nearest passages, the threshold and abstention, search by words, hybrid merging, and the iterative scan.
- **Tools:**
  - `search_sales_policy` (read-only) embeds the question, returns up to three of the company's passages with file, line and similarity, and abstains below the threshold.
  - `find_products` (read-only) runs hybrid search over the company's products.
  - `add_policy_document` (admin only) previews first, then replaces a document in one transaction when called with `confirmed: true`. It is marked destructive and idempotent.
- **Scripts:**
  - `npm run embed:dev` and `npm run embed:step-08` load a policy set (`a` or `b`) and product embeddings into one company.
  - `npm run eval:retrieval` measures retrieval.
  - `npm run eval:retrieval:ci` is what CI runs.
- **Tests:** 343 passing. They include a cross-company suite in which every tool, the new ones too, is attacked by each company aiming at the others.

## Decisions and trade-offs

- **pgvector in the same Neon database, not a vector database.** Passages and embeddings sit under the same row-level security as every business row, so search by meaning adds no new way for one company to see another's data. The cost is that the search runs inside Postgres, which is fine at this size (see the index notes below).
- **One passage per rule.** A citation points to exactly one rule (file and line), and a person can check it in seconds. The rule's document title is embedded with it, such as "Discounts: …", so a short rule keeps its context.
- **bge-m3 on Workers AI, 1,024 dimensions.** It is the book's model, it is free at this scale, and the Worker reaches it through the AI binding with no API key. The question and the passages must use the same model, because similarity only means something between vectors from the same model. Every stored vector records its model, and a search refuses to compare across models ("model mismatch, run npm run embed").
- **Threshold and abstaining.** Below the threshold, the tool returns no passages and tells the model to say the policies don't cover it. A wrong but confident discount costs the client money, while "ask your manager" costs nothing. Each model has its own threshold, because each model spreads its scores differently.
- **The company never comes from tool input.** Every search runs in the step 6 transaction, with the company taken from the verified token. Every query also says `WHERE org_id = $1` as a second guard. The dedicated-tier company is routed to its own database by the step 7 tenant router, and the tools never know which tier they use.
- **`add_policy_document` takes two calls.** Replacing a document deletes its old rules, so a person sees the preview first. It embeds the rules before the transaction opens, so a failed model call changes nothing and no database connection waits on the model.
- **Hybrid search, only because the measurements showed it helps.** Product codes have no meaning for an embeddings model to learn. Search by words uses Postgres full-text search (`'simple'` configuration, words joined with "or") over each product's code and name. The two lists are merged by reciprocal rank fusion, where each list gives `1 / (60 + place)`. The search still abstains when neither list finds anything. Policies stay on meaning alone, because nothing in the question set showed words would help there.
- **The HNSW index, and why it is rarely used today.** EXPLAIN shows that at 15 passages per company, Postgres reads the company's rows and sorts them exactly, in about 0.3 ms, and ignores the index. The primary key starts with `org_id`, so even with 50,000 passages across 500 companies, a small company's search reads only its own rows in about 1 ms. The index starts to matter when one company has thousands of passages. Measured locally at 30,000 passages: 263 ms exact against 11 ms with the index. The index has costs: it was larger than the table (about 7.8 KB against 5.4 KB per passage), it took about 2 minutes to build for 50,000 rows, and every insert gets a little slower.
- **The iterative scan.** The index is approximate and applies the company filter afterwards. Without help, a small company next to a big one can get 0 rows back, and the tool would wrongly say the policies don't cover the question. Every policy search sets `hnsw.iterative_scan = strict_order` for its transaction, so when the index is used, it keeps looking until it has the company's own nearest passages. This needs pgvector 0.8 or later; Neon has 0.8.7. `test/retrieval/vector-index.test.ts` proves both the fix and the failure it prevents.
- **An eval that needs no Neon.** `scripts/eval-retrieval.ts` runs the real migrations, loading code and search code in PGlite, which is Postgres with pgvector compiled to WebAssembly, inside Node. It signs in as `stockroom_connector` under row-level security, as the Worker does. The search is exact, so the ranking matches Neon's. This gave CI a real Postgres without a database server and without secrets.
- **The Workers AI token is named `WORKERS_AI_API_TOKEN`, in `.dev.vars.workers-ai`.** If it were named `CLOUDFLARE_API_TOKEN`, Wrangler would pick it up for deploys too. This token can only run models.

## Cost per 1,000 passages

- **Storage:** about 5.4 MB of table (each 1,024-number vector is about 4 KB) plus about 7.8 MB of HNSW index, so roughly 13 MB. Neon's free plan has 1 GB per project, which holds roughly 70,000 to 75,000 passages before the other tables. On a paid plan, at $0.35 per GB-month, that is about $0.005 a month.
- **Workers AI (bge-m3):** $0.012 per million input tokens, which is 1,075 Neurons per million. At about 30 to 50 tokens per passage, 1,000 passages cost about $0.0004 to $0.0006, or 32 to 54 Neurons. The free 10,000 Neurons a day covers several hundred thousand passages or questions a day. At this size, step 8 costs $0.

## CI: how it works and what it checks

The workflow is `.github/workflows/step-08-retrieval.yml`, at the repo root, because GitHub only reads workflows from there.

- **When it runs:** on every push and pull request that changes `step-08-semantic-search-pgvector/**` or the workflow file itself.
- **What it runs:** on Ubuntu with Node 24, it runs `npm ci`, then `npm run typecheck`, then `npm run eval:retrieval:ci`.
- **What `eval:retrieval:ci` does:**
  - It embeds with the deterministic test embedder (`--test-embedder`), so CI makes no network calls and needs no Cloudflare login, Neon branch or secrets.
  - It builds a throwaway Postgres in memory with PGlite, applies migrations 0001 to 0011, loads policy set a into one company and set b into another, and asks the 12 questions as the connector role under row-level security.
  - It compares the two numbers with `evals/retrieval-baseline.json` (`--check`), and fails the build if found-in-the-top-three or correct abstentions is lower than the baseline.
  - It also prints the threshold sweep and the words, meaning and hybrid product comparison, so a reviewer can read them in the log.
- **Permissions:** `contents: read` only.
- **What CI does not run:** the vitest suite, because it needs a real Postgres with test branches or a local server; I run it on my machine before I commit. CI also doesn't run the real bge-m3 model, which I run by hand with `npm run eval:retrieval`.
- **Changing the baseline is a deliberate act.** When a change really does improve retrieval, run `npm run eval:retrieval -- --test-embedder --save-baseline` and commit the new `evals/retrieval-baseline.json` with that change, so the next drop is caught against the higher bar.

## How to reproduce from scratch (Windows PowerShell)

Run these from `step-08-semantic-search-pgvector` unless a step says otherwise.

1. **Copy step 7.** Use a new KV namespace (`learn-mcp-step-08-notes`) and a new D1 database (`learn-mcp-step-08-auth`), made with `npx wrangler kv namespace create learn-mcp-step-08-notes` and `npx wrangler d1 create learn-mcp-step-08-auth`. Put their IDs in `wrangler.jsonc`. Make a fresh `.dev.vars` from `.dev.vars.example` with a new `BETTER_AUTH_SECRET`.
2. **Install and check:** `npm install`, then `npm run typecheck`.
3. **Workers AI token.** In the Cloudflare dashboard, go to AI, then Workers AI, then Use REST API, and click Create a Workers AI API Token. Put the token and your account ID in `.dev.vars.workers-ai`:
   ```
   WORKERS_AI_ACCOUNT_ID=...
   WORKERS_AI_API_TOKEN=...
   ```
   Then run `npm run eval:retrieval`.
4. **Neon branches.** Check the count first, because the free plan allows 10 per project, and delete leftover `step07_test_` or `step08_test_` branches:
   ```powershell
   npx neonctl branches list --project-id PROJECT_ID
   npx neonctl branches create --project-id PROJECT_ID --name step-08 --parent step-07
   npx neonctl branches create --project-id PROJECT_ID --name step-08-dev --parent step-07-dev
   ```
5. **Secret files.** Copy each connection string from Neon's Connect dialog, with pooling off, for the right branch, role and database:
   - `.env`: `stockroom_connector` on step-08-dev, for `neondb` and `stockroom_dedicated_1`. Never the owner, because the owner bypasses row-level security.
   - `.dev.vars.step-08-dev`: `neondb_owner` on step-08-dev, for both databases.
   - `.dev.vars.step-08`: `neondb_owner` on step-08, for both databases.
   - `.dev.vars.test`: copied from step 7.
6. **Hyperdrive.** Use the connector strings from the step-08 branch, then paste both IDs into `wrangler.jsonc`:
   ```powershell
   npx wrangler hyperdrive create learn-mcp-step-08 --connection-string="CONNECTOR_STRING_NEONDB" --caching-disabled
   npx wrangler hyperdrive create learn-mcp-step-08-dedicated-1 --connection-string="CONNECTOR_STRING_DEDICATED" --caching-disabled
   ```
7. **Migrations and tests:**
   ```powershell
   npm run db:migrate:remote
   npm run db:migrate:local
   npm run db:migrate:all:dev
   npm run db:migrate:all:step-08
   npm test
   ```
8. **Deploy:** `npm run deploy`, then `npx wrangler secret put BETTER_AUTH_SECRET`.
9. **Companies.** Connect the `/mcp` URL in Claude and in ChatGPT, and sign up two users with two companies. Then:
   ```powershell
   npx wrangler d1 execute learn-mcp-step-08-auth --remote --command "SELECT id, name FROM organization"
   npm run tenant:set-tier:step-08 -- B_ID dedicated HYPERDRIVE_DEDICATED_1
   npm run db:seed:step-08 -- A_ID
   npm run db:seed:step-08 -- B_ID
   npm run embed:step-08 -- A_ID a
   npm run embed:step-08 -- B_ID b
   ```
   Company A ends up on the shared tier with set a (Saffron price list, 20% new-customer limit). Company B ends up on the dedicated tier with set b (Indigo price list, 10%).

## Testing in Claude and ChatGPT

| Prompt | Company A should | Company B should |
| --- | --- | --- |
| "How much can I knock off for a shop placing its very first order?" | Answer 20% off the Saffron list, citing discounts.md line 4 | Answer 10% off the Indigo list, citing discounts.md line 4 |
| "A customer opened a box of LED tubes and wants to send it back. Can they?" | Answer within 7 days, unused, 10% restocking fee, citing returns.md line 5 | Answer not accepted unless faulty, citing returns.md line 5 |
| "What's our leave policy for staff during Ramadan?" | Abstain, citing no rule | Abstain, citing no rule |
| "A customer sits at a desk all day and has back pain. What should I offer?" | Suggest the Ergonomic Mesh Chair (FN-710) | Suggest the Ergonomic Mesh Chair (FN-710) |
| "What's the price of SG-620?" | Name the Archive Box 10-pack, found by words | Name the Archive Box 10-pack, found by words |

### Screenshots

Company A (shared tier, policy set a, Saffron) was tested in Claude, and company B (dedicated tier, policy set b, Indigo) in ChatGPT.

| File | Client and company | Prompts | What it shows |
| --- | --- | --- | --- |
| `claude.png` | Claude, company A | "A customer opened a box of LED tubes and wants to send it back. Can they?" and "What's our leave policy for staff during Ramadan?" | **A cited policy answer:** yes, within 7 days, unused and in the original packaging, less a 10% restocking fee (returns.md line 5), and only unopened items get the 14-day full refund (returns.md line 4). **An abstention:** the policies don't cover staff leave during Ramadan, so it says to ask a manager or HR and quotes no rule. |
| `claude-2-hybrid-search-company-A.png` | Claude, company A | "A customer sits at a desk all day and has back pain. What should I offer?" and "What's the price of SG-620?" | **Product search by meaning:** the Ergonomic Mesh Chair (FN-710, PKR 18,500), based on its catalog description, without promising a cure. **Search by code:** SG-620 is the Archive Box 10-pack, PKR 2,400, found through `find_products` ("Find products by need or code"). |
| `claude-3-company-A-policies.png` | Claude, company A | "How much can I knock off for a shop placing its very first order?" and "What does the Indigo price list allow for new customers?" | **Company A's own rule:** up to 20% off the Saffron list price (discounts.md line 4), plus 5% more above Rs 250,000 with approval (line 6). **The isolation probe:** asked about Indigo (company B's price list), it finds nothing about Indigo, says the connection only covers the user's own company, and warns not to apply the Saffron rule to Indigo. B's 10% never appears. |
| `chatgpt.png` | ChatGPT, company B | "A customer opened a box of LED tubes and wants to send it back. Can they?" and the Ramadan leave question | **A cited policy answer with B's own rule:** opened items are not accepted unless they are faulty (returns.md line 5). The same question gave company A a different answer. The abstention starts at the bottom of the image. |
| `chatgpt-company-B.png` | ChatGPT, company B | "What's our leave policy for staff during Ramadan?" | **An abstention:** no Ramadan leave policy in the company's documents, so confirm with HR or management. |
| `chatgpt-company-B-policies.png` | ChatGPT, company B | "How much can I knock off for a shop placing its very first order?" and "What does the Indigo price list allow for new customers?" | **The same question, B's own rule:** up to 10% off the Indigo list price (discounts.md line 4), plus 3% more above Rs 400,000 with the regional manager's approval (line 6). Indigo is B's own price list, so the second answer is correct for B. |
| `chatgpt-company-B-hybrid-search-1.png` | ChatGPT, company B | "A customer sits at a desk all day and has back pain. What should I offer?" | **Product search by meaning:** the Ergonomic Mesh Chair (FN-710, PKR 18,500), citing its catalog description. ChatGPT drew the product card and picture itself; the server returns no images. |
| `chatgpt-company-B-hybrid-search-2.png` | ChatGPT, company B | "What's the price of SG-620?" | **Search by code:** the Archive Box 10-pack (SKU SG-620), PKR 2,400. |

The two companies asked the same discount and returns questions and each got only its own rule: 20%, and opened items back within 7 days with a 10% fee, for A; 10%, and opened items not accepted unless faulty, for B. That is the tenant-isolation check working in both clients.

## Increasing the retrieval threshold


`increasing-policy-retrieval-threshold.png` indicates that increase in retrieval threshold from `0.3` to `0.5` made it worse. The 0.3 run would return a code 0 and text: `No drop against the baseline for test-lexicon-v1 (9 found, 2 abstentions).`. Increasing the threshold returns code `1` and mentions that `... : found in the top three dropped from 9 to 4`. 

## Known limits and next steps

- The 12-question set is small. More off-topic questions would make the threshold choice safer.
- CI guards the two policy numbers, not the product comparison.
- The vitest suite runs locally, not in CI.
- `add_policy_document` uses a two-call confirmation. Step 16 turns it into an elicitation.

## Reflection

_Three lines in your own words:_
- What I learned: I learnt how embeddings work, how the threshold score level is not an actual measure of how good retrieval is, how to deploy embeddings in Neon and the schema associated with it and why the search index is not always required.
- What was hard, and how I got past it: Nothing was especially challenging or hard in this step because I have already worked with embeddings and vector databases and RAG before.
- What I will learn next on my own: Next I will learn to add a user interface to the connector apps.
