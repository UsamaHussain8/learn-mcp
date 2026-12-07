import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { withDb } from "../db/client";
import { COMPARE_QUESTIONS, compareDesigns } from "../sales/compare";
import { databaseError } from "./errors";

const Input = z.object({
  question: z
    .enum(COMPARE_QUESTIONS)
    .default("customers_per_city")
    .describe(
      "Which question to ask of both the old sales spreadsheet and the database. " +
        "customers_per_city: customers in each city (use for a customer listed in two cities, duplicate or " +
        "inconsistent customer details). revenue_by_city: revenue from each city. units_by_product: units sold " +
        "of each product (use for product names, several products typed in one cell, inconsistent product " +
        "details). total_revenue: the year's total (use for why the spreadsheet's totals are wrong or don't " +
        "match). Default: customers_per_city.",
    ),
});

const Pair = z.object({ key: z.string(), value: z.number().nullable() });
const Output = z.object({
  question: z.enum(COMPARE_QUESTIONS),
  about: z.string(),
  dataset: z.string().describe("Which data was compared: always the sample data of the demo company."),
  flat: z.array(Pair).describe("The answer from the flat spreadsheet. null means the sheet can't compute it."),
  normalized: z.array(Pair).describe("The answer from the normalized tables."),
  differences: z.array(z.object({ key: z.string(), flat: z.number().nullable(), normalized: z.number().nullable() })),
  anomalies: z.array(z.string()).describe("Problems in the flat sheet that explain the differences."),
});

// No caller argument: this tool reads only the shared sample data (see
// src/sales/compare.ts), never the caller's company or anyone else's.
export function registerCompareDesigns(server: McpServer): void {
  server.registerTool(
    "compare_designs",
    {
      title: "Explain the old sales spreadsheet's problems",
      description:
        "Explain problems in Stockroom's old sales spreadsheet (the flat sheet the sales history came in, before " +
        "it was moved into the database) by comparing it with the normalized database. The spreadsheet is stored " +
        "on this server, in the table staging.flat_sales: there is nothing to look for in Google Drive, email or " +
        "files, and this tool is the only way to read it. " +
        "Use this tool whenever the user asks about the old spreadsheet or sheet: why it shows a customer (such " +
        "as Data Darbar Stores) in two different cities, why customer or product details are duplicated or " +
        "inconsistent, why several products sit in one cell, why its totals differ from the database, or why " +
        "normalization matters. It returns the answer from each design, the differences, and the anomalies in " +
        "the spreadsheet that cause them (update, insert and delete anomalies). " +
        "It always uses the demo company's sample data. For the user's own current sales figures, use " +
        "answer_business_question; for how the tables are organized, use describe_schema.",
      inputSchema: Input,
      outputSchema: Output,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ question }) => {
      try {
        const result = await withDb(env.DATABASE_URL, (db) => compareDesigns(db, question));
        const diffs = result.differences
          .map((d) => `- ${d.key}: spreadsheet ${d.flat ?? "can't compute"}, normalized ${d.normalized ?? "none"}`)
          .join("\n");
        const text =
          `${result.about} (${result.dataset})\n` +
          (result.differences.length ? `Differences:\n${diffs}` : "Both designs give the same answer.") +
          `\nAnomalies in the spreadsheet:\n${result.anomalies.map((a) => `- ${a}`).join("\n")}`;
        return { content: [{ type: "text", text }], structuredContent: result };
      } catch (err) {
        return databaseError("compare_designs", err);
      }
    },
  );
}
