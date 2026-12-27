import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { confirmAction } from "../confirm/confirm";
import { confirmationToken, HOW_TO_CONFIRM, orConfirmation } from "../confirm/shapes";
import { forTenant } from "../db/for-tenant";
import { MonthlySalesTarget, readPlaybook } from "../playbook/playbook";
import { CURRENCIES, getCompanySettings, readSettings, Settings, updateCompanySettings } from "../settings/settings";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError } from "../answers/errors";
import { checkWriteLimit } from "../state/rate-limit";
import { needsAdmin, needsRead } from "./scopes";

function asText(s: Settings): string {
  const largeOrder = s.large_order_from === null ? "not set" : `${s.currency} ${s.large_order_from}`;
  const month = new Date(Date.UTC(2026, s.fiscal_year_start_month - 1, 1)).toLocaleString("en", { month: "long", timeZone: "UTC" });
  return `Currency: ${s.currency}. Fiscal year starts in ${month}. An order counts as large from: ${largeOrder}.`;
}

// The target lives in the playbook and is changed with update_company_playbook,
// but without it here no tool could answer "have we hit our target?" in an app
// that can't load the playbook skill. It is one goal for every month.
const SettingsWithTarget = Settings.extend({
  monthly_sales_target: MonthlySalesTarget.describe(
    "The company's revenue goal for a calendar month, in its reporting currency. The same goal applies to every month, this one included. null if not set.",
  ),
});

export function registerGetCompanySettings(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "get_company_settings",
    {
      title: "Get company settings",
      description:
        "Get the user's company's settings: its reporting currency, the month its fiscal year starts, large_order_from " +
        "(the order total from which an order counts as large) and monthly_sales_target (its revenue goal for a month). For " +
        "\"have we hit our target?\", compare that goal with the month's revenue from get_sales_summary. Any member can read them.",
      inputSchema: z.strictObject({}),
      outputSchema: SettingsWithTarget,
      scopeChallenge: needsRead,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        // The target is read from the database each time, not from the settings
        // cache: update_company_playbook doesn't clear that cache.
        const [settings, { monthly_sales_target }] = await Promise.all([
          getCompanySettings(tenant),
          forTenant(tenant, (db) => readPlaybook(db, tenant.orgId)),
        ]);
        const target = monthly_sales_target === null ? "not set" : `${settings.currency} ${monthly_sales_target}`;
        return {
          content: [{ type: "text", text: `${asText(settings)} Monthly sales target: ${target}.` }],
          structuredContent: { ...settings, monthly_sales_target },
        };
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
    large_order_from: z
      .number()
      .min(0)
      .max(1_000_000_000)
      .nullable()
      .optional()
      .describe("The order total, in the company's currency, from which an order counts as large. null clears it."),
    confirmation_token: confirmationToken,
  })
  .refine((v) => v.currency !== undefined || v.fiscal_year_start_month !== undefined || v.large_order_from !== undefined, {
    message: "Give at least one setting to change: currency, fiscal_year_start_month or large_order_from.",
  });

export function registerUpdateCompanySettings(server: McpServer, tenant: Tenant): void {
  server.registerTool(
    "update_company_settings",
    {
      title: "Update company settings",
      description:
        "Change one or more of the user's company's settings: currency, fiscal_year_start_month or large_order_from. " +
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
