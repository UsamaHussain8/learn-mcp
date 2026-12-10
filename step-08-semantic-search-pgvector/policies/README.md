# Sample sales policies

Two policy sets for two test companies, loaded with `npm run embed:dev` or `npm run embed:step-08` (see `scripts/embed.ts`).

| Set | For | New-customer discount limit | Marker |
| --- | --- | --- | --- |
| `a/` | the shared-tier company | 20% | Saffron price list |
| `b/` | the dedicated-tier company | 10% | Indigo price list |

The two sets answer the same questions with different rules on purpose. Ask both companies "What's the most discount I can give a new customer?": each must cite its own rule. If one ever cites the other's number, a search has crossed companies, or the router sent a company to the wrong database. Each set names its own price list (in its owner lines and in discount rule 1), a word that appears in no other set, so a test can tell at a glance whose passage came back.

Format: the title on line 1 (`# Discounts`), an owner line, a blank line, then one numbered rule per line. Each rule becomes one passage, cited by file and line. The citation counts every line, so rule 1 is on line 4.

These are sample rules written for the bootcamp, not real business advice.
