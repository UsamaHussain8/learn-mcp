import { z } from "zod";
import { TenantEnvelopeSchema } from "../tenant/names";

// What the generate_sales_report Workflow is started with, and the shapes its
// steps save. One Zod schema per shape: the tool that starts a run builds its
// params through ReportParamsSchema, and the Workflow checks them again,
// because params are input too (the type parameter on WorkflowEntrypoint
// checks nothing at run time).

export const REPORT_LIMITS = {
  /** Order lines read per "read orders page N" step. About 80 KB saved per page, far below the 1 MiB a step may return. */
  linesPerPage: 1000,
  /** The most pages one run reads (200,000 lines), so a run stays far inside the Workflow step limit (1,024 on the free plan). */
  maxPages: 200,
  /** Products and customers listed by name in a report. The rest are added up as "others". */
  topN: 50,
} as const;

export const ReportParamsSchema = z.object({
  // The step 7 tenant envelope: the company and person the report is for, and
  // the request that started it. IDs only, never a token or a role: the role
  // is read again from the database by the steps that need it.
  tenant: TenantEnvelopeSchema,
  // The run's ID and the report's: the Workflow instance ID.
  reportId: z.uuid(),
  // The calendar year to report on (January 1 to December 31, UTC dates).
  year: z.number().int().min(2000).max(2100),
  // Step 14: the last calendar year, for a report over several. Left out for one year.
  toYear: z.number().int().min(2000).max(2100).optional(),
});

export type ReportParams = z.infer<typeof ReportParamsSchema>;

/** "2026", or "2024 to 2026" for a report over several years. */
export const yearsLabel = (year: number, toYear?: number | null) => (toYear && toYear !== year ? `${year} to ${toYear}` : String(year));

/** Whether a report covers more than a year of orders, so the person must confirm it first. */
export const needsConfirmation = (p: Pick<ReportParams, "year" | "toYear">) => (p.toYear ?? p.year) > p.year;

/** What the "measure report" step counted: what the run would read. */
export type ReportSize = { orders: number; lines: number; first_order: string | null; last_order: string | null };

/** Where the next page starts: after this (order_id, product_id), the page's sort key. */
export type PageCursor = { orderId: number; productId: number };

/**
 * One order line, kept small because every page is saved by the Workflow:
 * o order ID, m month (1 is January of the report's first year, 13 January of the next), p product ID, c customer ID, q quantity,
 * r the line's revenue in cents (quantity times the price paid).
 */
export type ReportLine = { o: number; m: number; p: number; c: number; q: number; r: number };

/** What a "read orders page N" step saves. Names are sent once per page, not once per line. */
export type OrdersPage = {
  lines: ReportLine[];
  products: Record<string, string>;
  customers: Record<string, string>;
  /** Set when there may be another page; null when this page was the last. */
  next: PageCursor | null;
};

const Money = z.number().describe("In the company's currency, rounded to 2 decimals.");

export const ReportTotalsSchema = z.object({
  year: z.number().int(),
  // Only on a report over several years.
  to_year: z.number().int().optional(),
  // The company's reporting currency, added when the report is saved, so a later
  // change of settings never relabels a finished report.
  currency: z.string().optional(),
  overall: z.object({ orders: z.number().int(), units: z.number().int(), revenue: Money }),
  // Every month of every year covered, in order, including months with no sales.
  by_month: z.array(z.object({ month: z.string(), orders: z.number().int(), units: z.number().int(), revenue: Money })),
  // The top products by revenue, then everything else added up.
  by_product: z.array(z.object({ product_id: z.number().int(), name: z.string(), units: z.number().int(), revenue: Money })),
  other_products: z.object({ products: z.number().int(), units: z.number().int(), revenue: Money }),
  // The top customers by revenue, then everything else added up.
  by_customer: z.array(z.object({ customer_id: z.number().int(), name: z.string(), orders: z.number().int(), revenue: Money })),
  other_customers: z.object({ customers: z.number().int(), orders: z.number().int(), revenue: Money }),
});

export type ReportTotals = z.infer<typeof ReportTotalsSchema>;

// ---------------------------------------------------------------------------
// Confirmation of a report over more than a year (step 14, "wait for confirmation")
// ---------------------------------------------------------------------------

/** The step a run is on while it waits for the answer. The task is input_required exactly then. */
export const CONFIRMATION_STEP = "wait for confirmation";

/** The event tasks/update sends to a run, with the person's answer. */
export const CONFIRMATION_EVENT = "report-confirmation";

/** How long a run waits for the answer before it ends as cancelled. */
export const CONFIRMATION_TIMEOUT = "24 hours";

// Who answered comes from the verified token of the request that answered,
// never from the answer itself. The Workflow checks it against the company and
// person the run was started for.
export const ConfirmationEventSchema = z.object({
  tenant: TenantEnvelopeSchema,
  confirmed: z.boolean(),
});

export type ConfirmationEvent = z.infer<typeof ConfirmationEventSchema>;

// ---------------------------------------------------------------------------
// Approval (the run's "wait for approval" step)
// ---------------------------------------------------------------------------

/** The event approve_report sends to a run. Letters, digits, - and _ only, as Workflows requires. */
export const APPROVAL_EVENT = "report-approved";

/** How long a saved report waits for an admin's approval before the run ends as expired. */
export const APPROVAL_TIMEOUT = "7 days";

// What approve_report sends with the event: only who approved it, from that
// admin's verified token. An event's payload is input too, so the Workflow
// checks it against this schema, and re-checks the approver's role in the
// database before it publishes anything.
export const ApprovalEventSchema = z.object({
  approverId: z.string().min(1).max(128),
  // The request that sent the approval, for the logs.
  requestId: z.string().min(1).max(128),
});

export type ApprovalEvent = z.infer<typeof ApprovalEventSchema>;
