import { env } from "cloudflare:workers";
import { forTenant } from "../db/for-tenant";
import { inSpan, whose } from "../spans";
import { tenantEnvelope } from "../tenant/names";
import type { Tenant } from "../tenant/tenant";
import { databaseError, safeLogFields, toolError } from "../answers/errors";
import { ReportParamsSchema, yearsLabel } from "./params";
import { recordRun } from "./store";

// Starts a run of the generate_sales_report Workflow for the signed-in user.
// Shared by start_sales_report (step 13) and generate_sales_report (step 14),
// so a report is the same run however it was asked for.

const thisYear = () => new Date().getUTCFullYear();

export type Started = { error: ReturnType<typeof toolError> } | { error?: undefined; reportId: string; year: number };

/**
 * `tool` names the calling tool, for messages and logs. `asked` is the year, or
 * undefined for this year. `to` is the last year, for a report over several.
 */
export async function startReport(tenant: Tenant, tool: string, asked: number | undefined, to?: number): Promise<Started> {
  const year = asked ?? thisYear();
  if (to !== undefined && to < year) return { error: toolError(`A report can't run from ${year} back to ${to}. Give the earlier year as year and the later one as to_year.`) };
  // The same year twice is a report on one year.
  const toYear = to === year ? undefined : to;
  const last = toYear ?? year;
  if (last > thisYear()) return { error: toolError(`${last} hasn't started yet, so there are no sales to report. Choose ${thisYear()} or earlier.`) };

  const reportId = crypto.randomUUID();
  // The step 7 tenant envelope, built from the verified token, through the
  // same schema the Workflow checks its params with.
  const params = ReportParamsSchema.parse({ tenant: tenantEnvelope(tenant), reportId, year, toYear });

  // Record the run BEFORE starting it, so its owner is known before
  // anything can ask about it, and its first step can check it.
  try {
    await forTenant(tenant, (db) => recordRun(db, tenant.orgId, { reportId, requestedBy: tenant.userId, year, toYear }));
  } catch (err) {
    return { error: databaseError(tool, err) };
  }

  try {
    // The instance ID is the report ID, which the Workflow checks.
    await inSpan("workflow.start", { ...whose(tenant), "stockroom.report_id": reportId }, () => env.SALES_REPORTS.create({ id: reportId, params }));
  } catch (err) {
    // The run is recorded but didn't start: get_report_status will say so.
    console.error(JSON.stringify({ event: "report_start_failed", reportId, orgId: tenant.orgId, requestId: tenant.requestId, ...safeLogFields(err) }));
    return { error: toolError("The report couldn't be started just now. Try the same call again in a moment.", "failed", "workflow") };
  }

  console.log(JSON.stringify({ event: "report_started", tool, reportId, orgId: tenant.orgId, userId: tenant.userId, requestId: tenant.requestId, years: yearsLabel(year, toYear) }));
  return { reportId, year };
}
