import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListOrders } from "./tools/list-orders";

// The factory: createMcpHandler calls this once per request, so every request
// gets a brand-new McpServer. One Worker isolate serves many requests at once,
// so nothing about a request may live in module scope.
// `caller` is who is calling: their user ID, the company they connected with
// and their current role, all from the verified token and D1 (src/auth/caller.ts).
// Tools that need it receive it from here, never from their own arguments.
//
// Step 5 replaced the KV notes tools, resource and prompt from steps 2 to 4
// with read-only sales tools over Neon Postgres (src/db/, src/sales/). None of
// them accepts SQL: they run fixed queries, filtered by the caller's company.
// From step 6 they reach Neon through Hyperdrive as stockroom_connector.
// compare_designs is gone: it read the step 5 sample sheet in the staging
// schema, outside the caller's company, which the connector may not read.
export function createServer(caller: Caller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-06",
    version: "0.1.0",
  });

  // Read-only sales tools, scoped to the caller's company.
  registerDescribeSchema(server, caller);
  registerAnswerBusinessQuestion(server, caller);
  registerListOrders(server, caller);
  registerGetSalesSummary(server, caller);

  // Writes one order, in one transaction, for the caller's company.
  registerCreateOrder(server, caller);

  // Admin-only: checks the caller's current role itself.
  registerListCompanyMembers(server, caller);

  return server;
}
