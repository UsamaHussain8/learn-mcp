import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { inviteMember } from "../auth/members";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, safeLogFields, toolError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsAdmin } from "./scopes";

const Input = z.strictObject({
  email: z.email({ error: "email must be a valid email address." }).max(254).describe("The email address of the person to invite."),
  role: z.enum(["member", "admin"]).default("member").describe("Their role once they join: member (default) or admin."),
  confirmation_token: confirmationToken,
});

const Output = orConfirmation(z.object({
  status: z.enum(["invited", "already_invited"]).describe("invited: a new invitation. already_invited: the open one was renewed."),
  email: z.string(),
  role: z.string(),
  expires_at: z.string().describe("When the invitation stops working (ISO 8601, UTC)."),
  accept_url: z.string().describe("The link the invited person opens to join. Stockroom sends no email: share it with them yourself."),
}));

export function registerInviteMember(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "invite_member",
    {
      title: "Invite a member",
      description:
        "Invite someone by email to join the user's company, as a member or an admin. Returns a link that the user must send " +
        "to that person themselves: Stockroom sends no email. The person signs in with that same email, which must be " +
        "verified, and accepts. Inviting the same email again renews the open invitation. " +
        HOW_TO_CONFIRM +
        " Only company admins may use this; " +
        "for anyone else it returns a 403 Forbidden error.",
      inputSchema: Input,
      outputSchema: Output,
      scopeChallenge: needsAdmin,
      // Writes an invitation; nothing is removed. Repeating it renews the same one.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ email, role, confirmation_token }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "invite_member");
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly("invite members");
      // No tool can take an invitation back, and it lets a new person in.
      const power =
        role === "admin"
          ? "As an ADMIN they can see all the company's sales data, remove people, and change its settings, policies and orders."
          : "As a member they can see the company's sales data and save orders.";
      const summary = `Invite ${email} to join your company as ${role}. ${power} The invitation works for 7 days and can't be withdrawn here.`;
      const decision = await confirmAction(ctx, tenant, { tool: "invite_member", args: { email, role }, summary, word: email }, confirmation_token);
      if (decision.state === "stop") return decision.result;
      if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: { confirmation: decision.confirmation } };
      try {
        const result = await inviteMember(tenant, email, role);
        if (result.status === "already_member") return toolError(`${result.email} is already a member of your company. Nothing was sent.`);
        const output = { status: result.status, email: result.email, role: result.role, expires_at: result.expiresAt, accept_url: result.acceptUrl };
        const verb = result.status === "invited" ? "Invited" : "Renewed the invitation for";
        return {
          content: [
            {
              type: "text",
              text:
                `${verb} ${result.email} as ${result.role}. Send them this link yourself (Stockroom sends no email): ${result.acceptUrl} ` +
                `It works until ${result.expiresAt}, and only for someone signed in with that verified email.`,
            },
          ],
          structuredContent: output,
        };
      } catch (err) {
        console.error(JSON.stringify({ event: "directory_error", tool: "invite_member", orgId: tenant.orgId, ...safeLogFields(err) }));
        return toolError("The invitation couldn't be saved just now. Try the same call again in a moment.", "failed", "directory");
      }
    },
  );
}
