import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { CURRENCIES, getCompanySettings, Settings, updateCompanySettings } from "../settings/settings";
import type { Tenant } from "../tenant/tenant";
import { adminOnly, databaseError } from "./errors";
import { checkWriteLimit } from "../state/rate-limit";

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
      inputSchema: z.object({}),
      outputSchema: Settings,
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
  .object({
    currency: z.enum(CURRENCIES).optional().describe(`The reporting currency, one of ${CURRENCIES.join(", ")}. It only relabels amounts; no price is converted.`),
    fiscal_year_start_month: z.number().int().min(1).max(12).optional().describe("The month the fiscal year starts: 1 = January ... 12 = December."),
    sales_threshold: z
      .number()
      .min(0)
      .max(1_000_000_000)
      .nullable()
      .optional()
      .describe("The order total, in the company's currency, from which an order counts as large. null clears it."),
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
        "error. Changing the currency relabels amounts and converts nothing, so confirm with the user first.",
      inputSchema: UpdateInput,
      outputSchema: Settings,
      // Not read-only: it saves. Not destructive: it only replaces setting
      // values, which can be set back. Idempotent: the same call twice leaves
      // the same settings.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (patch) => {
      // The write rate limit comes first (src/state/rate-limit.ts), so a
      // refused call changes nothing.
      const limited = await checkWriteLimit(tenant, "update_company_settings");
      if (limited) return limited;
      if (tenant.role !== "admin") return adminOnly("change company settings");
      try {
        const settings = await updateCompanySettings(tenant, patch);
        return { content: [{ type: "text", text: `Saved. ${asText(settings)}` }], structuredContent: settings };
      } catch (err) {
        return databaseError("update_company_settings", err);
      }
    },
  );
}
