import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { CURRENCIES, getCompanySettings, readSettings, Settings, updateCompanySettings } from "../settings/settings";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError } from "./errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsAdmin, needsRead } from "./scopes";

function asText(s: Settings): string {
  const threshold = s.sales_threshold === null ? "not set" : `${s.currency} ${s.sales_threshold}`;
  const month = new Date(Date.UTC(2026, s.fiscal_year_start_month - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
  return `Currency: ${s.currency}. Fiscal year starts in ${month}. Sales threshold (large order from): ${threshold}.`;
}

export function registerGetCompanySettings(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's company's settings: its reporting currency, the month its fiscal year starts, and its sales threshold " +
        "(the order total from which an order counts as large). Any member can read them.",
      inputSchema: z.strictObject({}),
      outputSchema: Settings,
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const settings = await getCompanySettings(tenant);
        return { content: [{ type: "text", text: asText(settings) }], structuredContent: settings };
      } catch (err) {
        return databaseError("get_company_settings", err);
      }
    },
  );
}

const UpdateInput = z
  .strictObject({
    currency: z.enum(CURRENCIES).optional().describe(`The reporting currency, one of ${CURRENCIES.join(", ")}. It only relabels amounts; no price is converted.`),
    fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the fiscal year starts: 1 = January ... 12 = December."),
    sales_threshold: z
      .number()
      .min(0)
      .max(1_000_000_000)
      .nullable()
      .optional()
      .describe("The order total, in the company's currency, from which an order counts as large. null clears it."),
    confirmation_token: confirmationToken,
  })
  .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.sales_threshold !== undefined, {
    message: "Give at least one setting to change: currency, fiscal_year_start_month or sales_threshold.",
  });

export function registerUpdateCompanySettings(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more of the user's company's settings: currency, fiscal_year_start_month or sales_threshold. " +
        "Settings you leave out stay as they are. Only company admins may use this; for anyone else it returns a 403 Forbidden " +
        "error. Changing the currency relabels amounts and converts nothing. " +
        HOW_TO_CONFIRM,
      inputSchema: UpdateInput,
      outputSchema: orConfirmation(Settings),
      scopeChallenge: needsAdmin,
      // Not read-only: it saves. Not destructive: it only replaces setting
      // values, which can be set back. Idempotent: the same call twice leaves
      // the same settings.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ confirmation_token, ...patch }, ctx) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "update_company_settings");
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly("change company settings");
      try {
        // It can be set back, but it changes what everyone in the company sees,
        // so text that fools the model must not be enough to do it.
        const old = await forTenant(tenant, (db) => readSettings(db, tenant.orgId));
        const summary = `Change your company's settings for everyone in it.\nNow: ${asText(old)}\nNew: ${asText({ ...old, ...patch })}\nNo amount is converted.`;
        const decision = await confirmAction(ctx, tenant, { tool: "update_company_settings", args: patch, summary, word: "CHANGE" }, confirmation_token);
        if (decision.state === "stop") return decision.result;
        if (decision.state === "preview") return { content: [{ type: "text", text: decision.text }], structuredContent: { confirmation: decision.confirmation } };
        const settings = await updateCompanySettings(tenant, patch);
        return { content: [{ type: "text", text: `Saved. ${asText(settings)}` }], structuredContent: settings };
      } catch (err) {
        return databaseError("update_company_settings", err);
      }
    },
  );
}
