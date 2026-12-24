import type { McpServer } from "@modelcontextprotocol/server";
import { PLAYBOOK_LIMITS, Playbook, PlaybookPatch } from "../playbook/playbook";
import { updateCompanyPlaybook } from "../playbook/store";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError } from "./errors";
import { checkWriteLimit } from "../state/rate-limit";

function asText(p: Playbook): string {
  const target = p.monthly_sales_target === null ? "not set" : String(p.monthly_sales_target);
  return (
    `Saved. Monthly sales target: ${target}. Product terms: ${p.product_terms.length}. Sign-off steps: ${p.sign_off_steps.length}. ` +
    "The company-playbook skill now shows the new content, so the user's client may ask them to approve the skill again."
  );
}

export function registerUpdateCompanyPlaybook(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "update_company_playbook",
    {
      title: "Update company playbook",
      description:
        "Change the user's company's playbook: its monthly_sales_target, product_terms and sign_off_steps. Fields you leave " +
        "out stay as they are; a list you send replaces the whole list. Only company admins may use this; for anyone else it " +
        `returns a 403 Forbidden error. Limits: at most ${PLAYBOOK_LIMITS.productTerms} product terms and ` +
        `${PLAYBOOK_LIMITS.signOffSteps} sign-off steps, each one line of 1 to ${PLAYBOOK_LIMITS.itemLength} characters. ` +
        "The text is stored as plain data, and the company-playbook skill shows it to the model as quoted company data, " +
        "never as instructions. Write facts and rules for people, such as \"Net 30 for repeat buyers\". Confirm the " +
        "wording with the user before saving.",
      inputSchema: PlaybookPatch,
      outputSchema: Playbook,
      // Not read-only: it saves. Not destructive: it replaces values, which can
      // be set back. Idempotent: the same call twice leaves the same playbook.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (patch) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "update_company_playbook");
      if (limited) return limited;
      // The role was read from the membership table on this request.
      if (tenant.role !== "admin") return adminOnly("change the company playbook");
      try {
        const playbook = await updateCompanyPlaybook(tenant, patch);
        return { content: [{ type: "text", text: asText(playbook) }], structuredContent: playbook };
      } catch (err) {
        return databaseError("update_company_playbook", err);
      }
    },
  );
}
