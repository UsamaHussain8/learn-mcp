# Verification: step 17, 29 December 2026, commit 07226b1

Written by Claude from the recorded results. The choices and the oracle answers are mine.

The live server was `learn-mcp-step-17`, deployed on 29 December 2026 from commit 07226b1. On 31 December, commit db1c15b replaced it. It changes only wording: one sentence in `add_to_draft`'s description and two in the server's instructions. Level 1 and level 2 passed again on it ([CI run](https://github.com/UsamaHussain8/learn-mcp/actions/runs/52825385524)). Levels 3 and 4 were not repeated, because no calculation, query or widget changed.

The level 4 comparison and the first browser check ran earlier that day, on the server as it was at d6afa90. They found the short labels described below. Since then, only the chart's labels and the widgets' addresses have changed, not the code that works out the figures. The three affected cases were checked again on 07226b1.

| Level | What ran | Result | Evidence |
| --- | --- | --- | --- |
| 1. Source code | `npm run typecheck` and `bash scripts/check-architecture.sh` (rules 1 to 5) | pass | [CI run on 07226b1](https://github.com/UsamaHussain8/learn-mcp/actions/runs/52570499579) |
| 2. Automated tests | 948 tests in 67 files, in the Workers runtime, including the cross-tenant tests | pass | the same CI run |
| 2. Evals | 30 prompts, tool choice only, each asked 3 times; and 9 read-only prompts run for real. Both on 27 December | 27 of 30, and 9 of 9 | `evals/results/choice-after-changes.md`, `evals/results/connector.md` |
| 3. Browser | The browser inside the Claude app: 12 questions on claude.ai as Company A, 1 on ChatGPT as Company B | 10 of 13 matched at first; the other 3 match after the fix | `verification/browser/results.md` and its screenshots |
| 4. Domain | 15 oracle cases (17 comparisons) over MCP as two test users, money to 2 decimals | 15 of 15, on d6afa90 | `verification/oracle.md`, `verification/comparison.md` |

**My choices.** The cases and match rules are in `verification/oracle.md`. The browser driver is the one inside the Claude app, because it opens the real claude.ai and ChatGPT, so I could check the widgets where my users will see them. It needed no extension and no extra MCP server, and it kept the check apart from my everyday Chrome. The cost is that Claude can't click or type on claude.ai there, so I sent each question myself. Claude read the page and the console, and took the screenshots.

**Does the comparison catch errors?** Every case that could be compared matched the first time, so two wrong answers were planted in a temporary copy of the oracle: one order too many in September (case 7), and Company A's December sales given to Company B (case 13). The comparison caught both.

## What failed and what I changed

- **Short labels in the ranked charts (level 3, cases 2, 4 and 5).** The labels beside the bars were shortened, so Jinnah Stationers' 168,960 showed as 169K. The server's figures were right. I decided that the chart was wrong, not the rule. The labels now show the whole amount (88744e4), with a test in `test/currency.test.ts`.
- **Claude and ChatGPT kept showing the old chart after the deployment.** The chart's address hadn't changed, so they had most likely kept the old file. Each widget's address now holds a version worked out from its contents (07226b1), with tests in `test/widgets.test.ts`. Both apps showed the new chart after that, once I had refreshed the connector in each.
- **The latest import and report could be the wrong one (found by using the live server).** Two runs within the same second could be sorted wrongly, because the query sorted by a time cut to seconds. Fixed in 865f7ca, with `test/newest-first.test.ts`.
- **Three eval prompts don't pass every time.** They are listed in `evals/results/choice-after-changes.md`.

## What this does not prove

- **Real use.** Both companies hold the same 124 sample orders, plus one extra order for Company B. Nothing here tests large data, many users at once or real customers.
- **Amounts with paisa.** Every sample price is a whole rupee. Only the average order value (case 3) has decimals.
- **Ties in a ranking.** No case has two equal amounts. The category and city rankings have no rule for ties in the code.
- **Customers with the same name.** The sales summary groups customers by name and city, so two with the same name in the same city would be added together. The sample data has none.
- **Everything else in the apps.** The browser check covers questions that only read. It doesn't cover the order form, the import and report progress widget, or other tools. ChatGPT was asked one question.
- **Other roles.** Both test users are admins. The automated tests cover members, but the browser and oracle checks don't.
- **Any later version.** These results are for the commits named here. An AI can also choose a different tool next time.
- **Some console errors.** The pages logged 404 and 405 errors without saying where they came from. None names Stockroom.
