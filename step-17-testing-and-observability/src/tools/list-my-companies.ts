import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import { listMyCompanies } from "../auth/companies";
import type { Tenant } from "../tenant/tenant";
import { safeLogFields, toolError } from "../answers/errors";
import { needsRead } from "./scopes";

// No input at all: the tool lists the signed-in user's own companies, and it
// can't switch between them. A token speaks for the one company the user
// picked when connecting, for its whole life.
const Input = z.strictObject({});

const Output = z.object({
  current: z.string().describe("The company this connection works with."),
  companies: z
    .array(
      z.object({
        name: z.string().describe("The company's name."),
        role: z.string().describe("The user's role there: admin or member."),
        current: z.boolean().describe("True for the company this connection works with."),
      }),
    )
    .describe("Every company the user belongs to, oldest membership first."),
  how_to_switch: z.string().describe("What the user must do to work in another company."),
});

const HOW_TO_SWITCH =
  "This connection always works with one company. To work in another one, disconnect Stockroom in Claude or ChatGPT, " +
  "connect again, and pick that company when asked.";

export function registerListMyCompanies(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "list_my_companies",
    {
      title: "List my companies",
      description:
        "List every company the signed-in user belongs to, with their role in each, and which one this connection works with. " +
        "It can't change the company: a connection always works with the company picked when connecting. To use another one, " +
        "the user must disconnect Stockroom and connect again, picking that company.",
      inputSchema: Input,
      outputSchema: withNotice(Output),
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const mine = await listMyCompanies(env.DB, tenant.userId);
        const companies = mine.map((c) => ({ name: c.name, role: toRole(c.role), current: c.organizationId === tenant.orgId }));
        const current = companies.find((c) => c.current)?.name ?? "your company";
        const lines = companies.map((c) => `- ${plain(c.name)} (${c.role})${c.current ? " ← this connection" : ""}`);
        return dataResult(`You belong to ${companies.length} compan${companies.length === 1 ? "y" : "ies"}:\n${lines.join("\n")}\n${HOW_TO_SWITCH}`, { current, companies, how_to_switch: HOW_TO_SWITCH });
      } catch (err) {
        console.error(JSON.stringify({ event: "directory_error", tool: "list_my_companies", orgId: tenant.orgId, ...safeLogFields(err) }));
        return toolError("Your companies couldn't be listed just now. Try the same call again in a moment.", "failed", "directory");
      }
    },
  );
}

// Better Auth may store several roles; anyone with admin or owner is an admin.
function toRole(stored: string): "admin" | "member" {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}
