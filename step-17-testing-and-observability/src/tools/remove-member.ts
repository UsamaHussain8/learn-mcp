import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { dataResult, noted, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import { removeMember } from "../auth/members";
import { confirmAction } from "../confirm/confirm";
import { Confirmation, confirmationToken, HOW_TO_CONFIRM } from "../confirm/shapes";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, safeLogFields, toolError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsAdmin } from "./scopes";

const Input = z.strictObject({
  email: z.email({ error: "email must be a valid email address." }).max(254).describe("The email address of the member to remove."),
  confirmation_token: confirmationToken,
});

const Output = z.object({
  status: z.enum(["preview", "removed"]),
  member: z.object({ email: z.string(), name: z.string(), role: z.string() }),
  confirmation: Confirmation.optional().describe("Only in a preview: nobody was removed yet."),
});

// The same words whether nobody has that email or they are in another
// company, so the tool can't be used to find out who works elsewhere.
const NOT_FOUND = "No member of your company has that email address. list_company_members shows who is in it.";

export function registerRemoveMember(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "remove_member",
    {
      title: "Remove a member",
      description:
        "Remove a person from the user's company, by their email. They lose access on their very next request. " +
        HOW_TO_CONFIRM +
        " You can't remove yourself; another admin must. Only company admins may use this; for anyone else it returns a 403 Forbidden error.",
      inputSchema: Input,
      outputSchema: withNotice(Output),
      scopeChallenge: needsAdmin,
      // Destructive: it takes someone's access away. Idempotent: removing the
      // same person twice leaves the same result (the second call finds no one).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmation_token }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "remove_member");
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly("remove members");
      try {
        let result = await removeMember(tenant, email, false);
        if (result.status === "preview") {
          const { member } = result;
          const summary = `Remove ${plain(member.name)} <${member.email}> (${member.role}) from your company. They lose access on their next request, and need a new invitation to come back.`;
          const decision = await confirmAction(ctx, tenant, { tool: "remove_member", args: { email }, summary, word: member.email }, confirmation_token);
          if (decision.state === "stop") return decision.result;
          if (decision.state === "preview") {
            return { content: [{ type: "text", text: decision.text }], structuredContent: noted({ status: "preview" as const, member, confirmation: decision.confirmation }) };
          }
          result = await removeMember(tenant, email, true);
        }
        if (result.status === "not_found") return toolError(NOT_FOUND);
        if (result.status === "self") return toolError("You can't remove yourself. Ask another admin of your company to remove you.");
        const { member } = result;
        const text = `Removed ${plain(member.name)} <${member.email}> from your company. They lose access on their next request.`;
        return dataResult(text, { status: result.status, member });
      } catch (err) {
        console.error(JSON.stringify({ event: "directory_error", tool: "remove_member", orgId: tenant.orgId, ...safeLogFields(err) }));
        return toolError("The member couldn't be removed just now. Try the same call again in a moment.", "failed", "directory");
      }
    },
  );
}
