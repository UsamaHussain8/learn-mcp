import { z } from "zod";
import { oneLine, searchDay } from "../inputs";
import { Confirmation, confirmationToken } from "../confirm/shapes";
import { CurrencyField } from "../settings/currencies";

// The shapes of list_orders' input and output, in a module of their own that
// imports nothing but Zod (and Zod-only modules such as the currency list). The tool (src/tools/list-orders.ts) validates with
// them, and the OrdersTable widget (widgets/orders-table) uses their TypeScript
// types with `import type`, which disappears at build time: the widget gets
// the same field names as the tool without bundling Zod or any server code.

const day = (what: string) => searchDay.optional().describe(`${what}, as YYYY-MM-DD. Leave out for no limit.`);

export const ListOrdersInput = z
  .strictObject({
    from: day("Only orders on or after this day"),
    to: day("Only orders on or before this day"),
    customer: oneLine(100, 2)
      .optional()
      .describe("Only this customer's orders: part of the customer's name (any case), or their full email."),
    product: oneLine(100, 2)
      .optional()
      .describe("Only orders with at least one line for this product: part of the product name (any case)."),
    limit: z.number().int().min(1).max(50).default(20).describe("Orders per page, 1 to 50. Default 20."),
    cursor: z
      .string()
      .max(200)
      .regex(/^[A-Za-z0-9_-]+$/, "cursor must be the next_cursor from an earlier list_orders result.")
      .optional()
      .describe("next_cursor from the previous page, to get the next one. Send the same filters with it. Leave out for the first page."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

export const OrderSummary = z.object({
  order_id: z.number().int().describe("The company's own order number."),
  order_date: z.string().describe("YYYY-MM-DD."),
  customer: z.string(),
  city: z.string().describe("The customer's city now."),
  lines: z.number().int().describe("How many different products the order has."),
  units: z.number().int(),
  total: z.number().describe("What the customer paid for the whole order, in the company's reporting currency."),
});

export const ListOrdersOutput = z.object({
  currency: CurrencyField,
  orders: z.array(OrderSummary).describe("One page, newest first."),
  matching_orders: z.number().int().describe("How many orders match the filters in total, across all pages."),
  next_cursor: z.string().nullable().describe("Pass this as cursor to get the next page. null on the last page."),
});

/** What the model sends (before defaults are applied). */
export type ListOrdersArgs = z.input<typeof ListOrdersInput>;
/** One page of orders: list_orders' structuredContent. */
export type ListOrdersResult = z.infer<typeof ListOrdersOutput>;
export type OrderSummaryRow = z.infer<typeof OrderSummary>;

// ---------------------------------------------------------------------------
// get_sales_summary (the SalesChart widget)
// ---------------------------------------------------------------------------

export const GROUP_BY = ["month", "product", "customer"] as const;
export type GroupBy = (typeof GROUP_BY)[number];

export const SalesSummaryInput = z
  .strictObject({
    group_by: z
      .enum(GROUP_BY)
      .describe(
        "month: revenue for each month, for trends (\"how are sales this year?\"). product: products ranked by revenue (\"best sellers\"). customer: customers ranked by revenue (\"biggest customers\").",
      ),
    from: day("Only count orders on or after this day"),
    to: day("Only count orders on or before this day"),
    top: z
      .number()
      .int()
      .min(1)
      .max(36)
      .default(12)
      .describe("How many groups to show: the biggest products or customers, or the most recent months. 1 to 36, default 12. The rest are added up in everything_else."),
  })
  .refine((v) => !v.from || !v.to || v.from <= v.to, { message: "from must be on or before to.", path: ["from"] });

export const SalesSummaryOutput = z.object({
  currency: CurrencyField,
  group_by: z.enum(GROUP_BY),
  rows: z
    .array(
      z.object({
        group: z.string().describe("The month (YYYY-MM), product or customer."),
        detail: z.string().nullable().describe("The product's category or the customer's city. null for months."),
        orders: z.number().int(),
        units: z.number().int(),
        revenue: z.number().describe("Actually paid, in the company's reporting currency."),
        share_pct: z.number().describe("This group's share of total revenue, in percent."),
      }),
    )
    .describe("Months oldest first; products and customers biggest first. A month with no orders has no row."),
  everything_else: z
    .object({ groups: z.number().int(), units: z.number().int(), revenue: z.number() })
    .nullable()
    .describe("All the groups not shown, added up. null when every group is shown."),
  totals: z.object({ groups: z.number().int(), orders: z.number().int(), units: z.number().int(), revenue: z.number() }),
});

export type SalesSummaryResult = z.infer<typeof SalesSummaryOutput>;

// ---------------------------------------------------------------------------
// create_order (called by the OrderForm widget through the host)
// ---------------------------------------------------------------------------

/** Today in UTC, as YYYY-MM-DD: the default order date, and the latest one allowed. */
export function todayUtc(): string {
  return new Date().toISOString().slice(0, 10);
}

/** The most units on one order line, however the order arrives: a tool, a draft or a CSV. */
export const MAX_QUANTITY = 10_000;

// strictObject: an unknown field (say, unit_price) is an error, not silently
// dropped, so the model learns at once that it can't set it.
const OrderLine = z.strictObject({
  product: oneLine(100).describe("The product's exact name, any case, e.g. \"Oak Office Desk\"."),
  quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("Whole units, 1 to 10,000."),
});

export const CreateOrderInput = z
  .strictObject({
    customer: oneLine(254)
      .describe("Who the order is for: the customer's email (best), or their exact name, any case. The customer must already exist."),
    lines: z
      .array(OrderLine)
      .min(1)
      .max(50)
      .describe("What they ordered, 1 to 50 lines, each product once. Prices come from the catalog; they can't be set here."),
    order_date: z
      .iso.date()
      .optional()
      .describe("The order's date, YYYY-MM-DD, from 2000-01-01 up to today. Leave out for today."),
    preview_only: z
      .boolean()
      .default(false)
      .describe("true only checks and prices the order: nothing is saved and nobody is asked to confirm. Leave out to place the order."),
    confirmation_token: confirmationToken,
  })
  .superRefine((v, ctx) => {
    const seen = new Set<string>();
    v.lines.forEach((line, i) => {
      const key = line.product.trim().toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: ["lines", i, "product"],
          message: `"${line.product}" appears more than once. Put each product on one line and add up the quantities.`,
        });
      }
      seen.add(key);
    });
    if (v.order_date && (v.order_date < "2000-01-01" || v.order_date > todayUtc())) {
      ctx.addIssue({ code: "custom", path: ["order_date"], message: "order_date must be between 2000-01-01 and today." });
    }
  });

export const CreateOrderOutput = z.object({
  currency: CurrencyField,
  status: z
    .enum(["preview", "created"])
    .describe("preview: checked and priced, NOT saved; ask the user to confirm. created: saved."),
  order_id: z.number().int().nullable().describe("The new order's number in the company. null in a preview."),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(
    z.object({
      product: z.string(),
      quantity: z.number().int(),
      unit_price: z.number().describe("Today's list price, in the company's reporting currency. Once created, fixed on this order."),
      line_total: z.number(),
    }),
  ),
  units: z.number().int(),
  total: z.number().describe("The order's total, in the company's reporting currency."),
  confirmation: Confirmation.optional().describe("Only in a preview, for an app that can't show the user a form."),
});

export type CreateOrderArgs = z.input<typeof CreateOrderInput>;
export type CreateOrderResult = z.infer<typeof CreateOrderOutput>;

// ---------------------------------------------------------------------------
// start_order (opens the OrderForm widget)
// ---------------------------------------------------------------------------

/** At most this many customers and products go to the form, in name order. */
export const ORDER_FORM_LIMIT = 200;

export const StartOrderInput = z.strictObject({
  customer: oneLine(254)
    .optional()
    .describe("Who the order seems to be for, if the user said: part of a name or an email. The form selects the match. Leave out if unknown."),
  lines: z
    .array(OrderLine)
    .max(50)
    .optional()
    .describe("Products and quantities the user already mentioned, to fill in the form. Leave out if none."),
});

export const StartOrderOutput = z.object({
  currency: CurrencyField,
  customers: z
    .array(z.object({ name: z.string(), email: z.string(), city: z.string() }))
    .describe(`The company's customers, by name, at most ${ORDER_FORM_LIMIT}.`),
  products: z
    .array(z.object({ name: z.string(), unit_price: z.number().describe("Today's list price, in the company's reporting currency.") }))
    .describe(`The company's catalog, by name, at most ${ORDER_FORM_LIMIT}.`),
  more_customers: z.boolean().describe("true if the company has more customers than were sent."),
  more_products: z.boolean().describe("true if the company has more products than were sent."),
  suggested: z.object({
    customer: z.string().nullable(),
    lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  }),
});

export type StartOrderResult = z.infer<typeof StartOrderOutput>;
