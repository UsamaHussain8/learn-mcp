import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { removeMember } from "../auth/members";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, toolError } from "./errors";
import { checkWriteLimit } from "../state/rate-limit";

const Input = z.object({
  email: z.email({ error: "email must be a valid email address." }).max(254).describe("The email address of the member to remove."),
  confirmed: z
    .boolean()
    .optional()
    .describe(
      "Leave out on the first call: it only shows who would be removed. Set true only after the user, in a later message, " +
        "has confirmed removing that person.",
    ),
});

const Output = z.object({
  status: z.enum(["preview", "removed"]),
  member: z.object({ email: z.string(), name: z.string(), role: z.string() }),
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
        "Remove a person from the user's company, by their email. They lose access on their very next request. Always two " +
        "steps: first call it WITHOUT confirmed, which removes nobody and shows who would be removed. Ask the user to confirm, " +
        "and only after they say yes, in a later message, call it again with the same email and confirmed: true. You can't " +
        "remove yourself; another admin must. Only company admins may use this; for anyone else it returns a 403 Forbidden error.",
      inputSchema: Input,
      outputSchema: Output,
      // Destructive: it takes someone's access away. Idempotent: removing the
      // same person twice leaves the same result (the second call finds no one).
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, confirmed }) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "remove_member");
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly("remove members");
      try {
        const result = await removeMember(tenant, email, confirmed === true);
        if (result.status === "not_found") return toolError(NOT_FOUND);
        if (result.status === "self") return toolError("You can't remove yourself. Ask another admin of your company to remove you.");
        const { member } = result;
        const text =
          result.status === "preview"
            ? `This would remove ${member.name} <${member.email}> (${member.role}) from your company. Nothing has changed yet. ` +
              "Ask the user to confirm, then call remove_member again with confirmed: true."
            : `Removed ${member.name} <${member.email}> from your company. They lose access on their next request.`;
        return { content: [{ type: "text", text }], structuredContent: { status: result.status, member } };
      } catch (err) {
        console.error(JSON.stringify({ tool: "remove_member", orgId: tenant.orgId, error: err instanceof Error ? err.message : String(err) }));
        return toolError("The member couldn't be removed just now. Try the same call again in a moment.");
      }
    },
  );
}
