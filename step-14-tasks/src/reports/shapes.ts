import { z } from "zod";

// What the report tools answer with, apart from the code that works it out
// (src/reports/status.ts), so the TaskStatus widget can use the types without
// any server code.

export const STATUSES = ["queued", "running", "waiting", "paused", "complete", "errored", "terminated", "unknown"] as const;

export const Summary = z.object({
  orders: z.number().int(),
  units: z.number().int(),
  revenue: z.number(),
  best_month: z.string().nullable().describe("The month with the most revenue, as YYYY-MM, or null if nothing sold."),
  top_product: z.string().nullable(),
  top_customer: z.string().nullable(),
  currency: z.string().nullable().describe("The company's reporting currency when the report was saved. Nothing is converted."),
  trend: z
    .array(z.object({ period: z.string(), revenue: z.number() }))
    .describe("Revenue over time, oldest first: by month (YYYY-MM), or by year (YYYY) for a report over more than 3 years."),
  top_products: z.array(z.object({ name: z.string(), revenue: z.number() })).describe("The 5 best products by revenue."),
  top_customers: z.array(z.object({ name: z.string(), revenue: z.number() })).describe("The 5 best customers by revenue."),
  saved_at: z.string(),
  published_at: z.string().nullable().describe("When an admin's approval published it; null if not published."),
});

export const ReportStatusOutput = z.object({
  report_id: z.uuid(),
  year: z.number().int(),
  to_year: z.number().int().nullable().describe("The last year covered, for a report over several years. Null for one year."),
  status: z
    .enum(STATUSES)
    .describe("queued or running: in progress. waiting: waiting for approval, for the user to confirm a long report, or between retries. complete: ended (see outcome). errored: a step failed every retry."),
  finished: z.boolean().describe("True when nothing more will happen to this run."),
  outcome: z
    .enum(["published", "refused", "expired", "cancelled"])
    .nullable()
    .describe("How it ended: published (approved), refused (someone lost the right; see error), expired (not approved in time) or cancelled (stopped before it was saved). Null while it runs."),
  awaiting_approval: z.boolean().describe("True when the report is saved and waiting for a company admin to call approve_report."),
  awaiting_confirmation: z.boolean().describe("True when the user must first confirm a report over more than a year, in the form their client shows."),
  progress: z
    .object({ message: z.string(), percent: z.number().int().min(0).max(100) })
    .nullable()
    .describe("How far a report that isn't saved yet has got. Null once it is saved or has ended."),
  current_step: z.string().nullable().describe("The step the run last started, such as 'read orders page 3' or 'wait for approval'."),
  error: z.string().nullable().describe("Why the run was refused, cancelled, expired or failed, if it was."),
  created_at: z.string(),
  summary: Summary.nullable().describe("Once the report is saved: its headline numbers."),
});

export type Summary = z.infer<typeof Summary>;
export type ReportStatus = z.infer<typeof ReportStatusOutput>;
