import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { dataResult, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import type { Tenant } from "../tenant/tenant";
import { listCompanyMembers } from "../auth/companies";
import { safeLogFields, toolError } from "../answers/errors";
import { needsAdmin } from "./scopes";

const ListCompanyMembersInput = z.strictObject({
  limit: z
    .number()
    .int()
    .min(1, { error: "limit must be at least 1." })
    .max(100, { error: "limit can be at most 100. Use nextCursor to get more members." })
    .default(50)
    .describe("How many members to return in this page, 1 to 100. Defaults to 50."),
  cursor: z
    .string()
    .regex(/^\d{1,6}$/, { error: "cursor must be the nextCursor from a previous list_company_members call." })
    .optional()
    .describe("The nextCursor from a previous list_company_members call, to get the next page."),
});

const Member = z.object({
  userId: z.string().describe("The member's user id."),
  name: z.string().describe("The member's name."),
  email: z.string().describe("The member's email address."),
  role: z.string().describe("Their role in the company: admin or member."),
  joinedAt: z.string().describe("When they joined the company."),
});

const ListCompanyMembersOutput = z.object({
  members: z.array(Member).describe("This page of the company's members, oldest first."),
  nextCursor: z.string().optional().describe("Pass this as cursor to get the next page. Missing on the last page."),
});

export function registerListCompanyMembers(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "list_company_members",
    {
      title: "List company members",
      description:
        "List the people in the signed-in user's company, with their name, email and role. " +
        "Only company admins may use this; for anyone else it returns a 403 Forbidden error.",
      inputSchema: ListCompanyMembersInput,
      outputSchema: withNotice(ListCompanyMembersOutput),
      scopeChallenge: needsAdmin,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ limit, cursor }) => {
      // The role was read from D1 on this request (src/auth/tenant.ts), so a
      // demoted admin is refused on their very next call.
      if (tenant.role !== "admin") {
        return toolError(
          "403 Forbidden: only company admins can list company members, and you are a member. " +
            "Ask an admin of your company if you need this list.",
        );
      }
      try {
        const offset = cursor ? Number(cursor) : 0;
        const page = await listCompanyMembers(env.DB, tenant.orgId, { limit, offset });
        const output = { members: page.members, ...(page.hasMore ? { nextCursor: String(offset + limit) } : {}) };
        const lines = page.members.map((m) => `- ${plain(m.name)} <${plain(m.email)}> (${plain(m.role)})`);
        const more = page.hasMore ? "\nMore members exist: call list_company_members again with the nextCursor." : "";
        return dataResult(`${page.members.length} member(s):\n${lines.join("\n")}${more}`, output);
      } catch (err) {
        console.error(JSON.stringify({ event: "directory_error", tool: "list_company_members", ...safeLogFields(err) }));
        return toolError("The company directory couldn't be read just now. Try the same call again in a moment.", "failed", "directory");
      }
    },
  );
}
