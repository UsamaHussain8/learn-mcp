import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Tenant } from "../tenant/tenant";
import { forTenant } from "../db/for-tenant";
import { describeSchema } from "../sales/schema";
import { databaseError } from "../answers/errors";
import { needsRead } from "./scopes";

const Input = z.strictObject({});

const Output = z.object({
  tables: z.array(
    z.object({
      table: z.string().describe("Table name."),
      rowsInYourCompany: z.number().int().describe("How many rows the signed-in user's company has in this table."),
      columns: z.array(z.object({ name: z.string(), type: z.string(), nullable: z.boolean() })),
      constraints: z
        .array(z.object({ kind: z.enum(["primary key", "foreign key", "unique", "check"]), definition: z.string() }))
        .describe("Keys and rules, as SQL. Every key starts with org_id, the company."),
    }),
  ),
});

export function registerDescribeSchema(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "describe_schema",
    {
      title: "Describe the sales database",
      description:
        "Describe Stockroom's sales database: the tables customers, categories, products, orders and order_items, " +
        "their columns, primary keys, foreign keys and rules, and how many rows the user's company has in each. " +
        "Use it when the user asks how the data is organized, what a table or key means, or why the design " +
        "is normalized. To answer a business question about the numbers, use answer_business_question instead.",
      inputSchema: Input,
      outputSchema: Output,
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const tables = await forTenant(tenant, (db) => describeSchema(db, tenant.orgId));
        const text = tables
          .map((t) => {
            const keys = t.constraints.filter((c) => c.kind !== "check").map((c) => `  ${c.definition}`);
            return `${t.table} (${t.rowsInYourCompany} rows in your company): ${t.columns.map((c) => c.name).join(", ")}\n${keys.join("\n")}`;
          })
          .join("\n\n");
        return { content: [{ type: "text", text }], structuredContent: { tables } };
      } catch (err) {
        return databaseError("describe_schema", err);
      }
    },
  );
}
