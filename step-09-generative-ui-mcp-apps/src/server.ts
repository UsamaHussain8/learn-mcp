import { McpServer } from "@modelcontextprotocol/server";
import { registerAddPolicyDocument } from "./tools/add-policy-document";
import { registerAnswerBusinessQuestion } from "./tools/answer-business-question";
import { registerCreateOrder } from "./tools/create-order";
import { registerDescribeSchema } from "./tools/describe-schema";
import { registerFindProducts } from "./tools/find-products";
import { registerGetSalesSummary } from "./tools/get-sales-summary";
import { registerGetCompanySettings, registerUpdateCompanySettings } from "./tools/company-settings";
import { registerInviteMember } from "./tools/invite-member";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListMyCompanies } from "./tools/list-my-companies";
import { registerListOrders } from "./tools/list-orders";
import { registerRemoveMember } from "./tools/remove-member";
import { registerSearchSalesPolicy } from "./tools/search-sales-policy";
import { registerStartOrder } from "./tools/start-order";
import type { Tenant } from "./tenant/tenant";
import { registerWidgetResources } from "./widgets/resources";

// The factory: createMcpHandler calls this once per request, so every request
// gets a brand-new McpServer. One Worker isolate serves many requests at once,
// so nothing about a request may live in module scope.
// `tenant` is the request's tenant context: the company the token speaks for,
// the user, their current role and the company's tier, resolved once per
// request from the verified token and D1 (src/tenant/tenant.ts). Every tool,
// resource and prompt receives it from here, never from its own arguments, and
// none of them accepts a company or user ID as input.
//
// Step 5 replaced the KV notes tools, resource and prompt from steps 2 to 4
// with read-only sales tools over Neon Postgres (src/db/, src/sales/). None of
// them accepts SQL: they run fixed queries, filtered by the tenant's company.
// From step 6 they reach Neon through Hyperdrive as stockroom_connector.
// compare_designs is gone: it read the step 5 sample sheet in the staging
// schema, outside the tenant's company, which the connector may not read.
export function createServer(tenant: Tenant): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-09",
    version: "0.1.0",
  });

  // MCP Apps widgets (step 9): the React UIs, as ui:// resources. No tool
  // points at them yet.
  registerWidgetResources(server);

  // Read-only sales tools, scoped to the tenant's company.
  registerDescribeSchema(server, tenant);
  registerAnswerBusinessQuestion(server, tenant);
  registerListOrders(server, tenant);
  registerGetSalesSummary(server, tenant);

  // Search by meaning (step 8): the company's own sales policies, cited by
  // file and line or abstaining, and its products by what they're for.
  registerSearchSalesPolicy(server, tenant);
  registerFindProducts(server, tenant);

  // Writes one order, in one transaction, for the tenant's company.
  registerCreateOrder(server, tenant);
  // Opens the OrderForm widget (step 9): reads customers and products only;
  // the form calls create_order itself, through the host.
  registerStartOrder(server, tenant);

  // The user's own companies, and how to switch (by reconnecting).
  registerListMyCompanies(server, tenant);

  // The company's settings: anyone reads, admins change (cached in KV).
  registerGetCompanySettings(server, tenant);
  registerUpdateCompanySettings(server, tenant);

  // Admin-only: each checks the tenant's current role itself.
  registerListCompanyMembers(server, tenant);
  registerInviteMember(server, tenant);
  registerRemoveMember(server, tenant);
  registerAddPolicyDocument(server, tenant);

  return server;
}
