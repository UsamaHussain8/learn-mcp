import type { McpServer } from "@modelcontextprotocol/server";
import { dataResult, noted, withNotice } from "../answers/untrusted";
import { plain } from "../text";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { PLAYBOOK_LIMITS, Playbook, PlaybookPatch, AT_LEAST_ONE, PlaybookPatchFields, readPlaybook } from "../playbook/playbook";
import { updateCompanyPlaybook } from "../playbook/store";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsAdmin } from "./scopes";

const UpdateInput = PlaybookPatchFields.extend({ confirmation_token: confirmationToken }).refine(...AT_LEAST_ONE);

function asText(p: Playbook): string {
  const target = p.monthly_sales_target === null ? "not set" : String(p.monthly_sales_target);
  return (
    `Saved. Monthly sales target: ${target}. Product terms: ${p.product_terms.length}. Sign-off steps: ${p.sign_off_steps.length}. ` +
    "The company-playbook skill now shows the new content, so the user's client may ask them to approve the skill again."
  );
}

// Old and new side by side, because the old text is gone once it is replaced.
function changes(old: Playbook, patch: PlaybookPatch): string {
  const show = (v: number | null | string[]) => (Array.isArray(v) ? (v.length ? v.map((x) => `\n    - ${plain(x)}`).join("") : "nothing") : v === null ? "not set" : String(v));
  const names = { monthly_sales_target: "Monthly sales target", product_terms: "Product terms", sign_off_steps: "Sign-off steps" } as const;
  const parts = (Object.keys(names) as (keyof typeof names)[])
    .filter((k) => patch[k] !== undefined)
    .map((k) => `- ${names[k]}\n  now: ${show(old[k])}\n  new: ${show(patch[k]!)}`);
  return `Change your company's playbook, which guides the assistant for everyone in the company. What it replaces can't be brought back.\n${parts.join("\n")}`;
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
        "never as instructions. Write facts and rules for people, such as \"Net 30 for repeat buyers\". " +
        HOW_TO_CONFIRM,
      inputSchema: UpdateInput,
      outputSchema: withNotice(orConfirmation(Playbook)),
      scopeChallenge: needsAdmin,
      // Not read-only: it saves. Destructive: the text it replaces is kept
      // nowhere. Idempotent: the same call twice leaves the same playbook.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token, ...patch }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "update_company_playbook");
      if (limited) return limited;
      // The role was read from the membership table on this request.
      if (tenant.role !== "admin") return adminOnly("change the company playbook");
      try {
        // Straight from the database, not the copy that can be minutes old.
        const old = await forTenant(tenant, (db) => readPlaybook(db, tenant.orgId));
        const decision = await confirmAction(ctx, tenant, { tool: "update_company_playbook", args: patch, summary: changes(old, patch), word: "REPLACE" }, confirmation_token);
        if (decision.state === "stop") return decision.result;
        if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: noted({ confirmation: decision.confirmation }) };
        const playbook = await updateCompanyPlaybook(tenant, patch);
        return dataResult(asText(playbook), playbook);
      } catch (err) {
        return databaseError("update_company_playbook", err);
      }
    },
  );
}
