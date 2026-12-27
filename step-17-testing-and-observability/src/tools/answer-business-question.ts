import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { answerQuestion, QUESTION_NAMES, QUESTIONS, type Row } from "../sales/questions";
import { CurrencyField } from "../settings/currencies";
import { type Currency, currencyFor } from "../settings/settings";
import { databaseError } from "../answers/errors";
import { needsRead } from "./scopes";

const Input = z.strictObject({
  question: z
    .enum(QUESTION_NAMES)
    .describe(QUESTION_NAMES.map((name) => `${name}: ${QUESTIONS[name].about}`).join(". ") + "."),
  year: z
    .number()
    .int()
    .min(2000)
    .max(2100)
    .optional()
    .describe("Only count orders from this calendar year, e.g. 2026. Leave out for all years. Not used by inactive_customers."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(50)
    .default(10)
    .describe("Most rows to return for ranked lists (top_products, top_customers, repeat_customers, inactive_customers). 1 to 50, default 10."),
  inactive_days: z
    .number()
    .int()
    .min(7)
    .max(730)
    .default(90)
    .describe("For inactive_customers only: a customer is inactive if their last order is older than this many days. Default 90."),
});

const Output = z.object({
  currency: CurrencyField,
  question: z.enum(QUESTION_NAMES),
  title: z.string(),
  rows: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))).describe("The answer, one object per row. Money is in the company's reporting currency."),
});

function asText(title: string, rows: Row[], currency: Currency): string {
  if (rows.length === 0) return `${title}: no rows.`;
  const lines = rows.map((r) => "- " + Object.entries(r).map(([k, v]) => `${k}: ${v === null ? "none" : plain(String(v))}`).join(", "));
  return `${title} (${rows.length} row(s), amounts in ${currency}):\n${lines.join("\n")}`;
}

export function registerAnswerBusinessQuestion(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "answer_business_question",
    {
      title: "Answer a sales question",
      description:
        "Answer one of ten fixed business questions from the user's company's sales data: revenue by month, best " +
        "products and customers, revenue by category or city, average order value, repeat and inactive customers, " +
        "products with no sales, and price changes. For revenue by month, product or customer prefer get_sales_summary, " +
        "which the user also sees as a chart. Pick the closest question and set year or limit if the user gives them. It " +
        "can't run other queries: if no question fits, say so instead of guessing. Revenue is the price actually paid. " +
        "Amounts are in the company's reporting currency, named in the result's currency field; nothing is converted. Its answer is text only.",
      inputSchema: Input,
      outputSchema: withNotice(Output),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question, year, limit, inactive_days }) => {
      try {
        const [rows, currency] = await Promise.all([
          forTenant(tenant, (db) => answerQuestion(db, tenant.orgId, question, { year, limit, inactiveDays: inactive_days })),
          currencyFor(tenant),
        ]);
        const title = QUESTIONS[question].title + (year ? `, ${year}` : "");
        return dataResult(asText(title, rows, currency), { currency, question, title, rows });
      } catch (err) {
        return databaseError("answer_business_question", err);
      }
    },
  );
}
