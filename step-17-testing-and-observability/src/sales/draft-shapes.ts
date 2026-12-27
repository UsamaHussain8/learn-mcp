import { z } from "zod";
import { oneLine } from "../inputs";
import { confirmationToken, orConfirmation } from "../confirm/shapes";
import { CreateOrderOutput, MAX_QUANTITY, todayUtc } from "./shapes";

// The shapes of the draft order tools (src/tools/draft-order.ts): add_to_draft,
// view_draft, clear_draft and submit_draft. The draft itself lives in the
// user's UserState Durable Object (src/state/user-state.ts).

const DraftLineInput = z.strictObject({
  product: oneLine(100).describe("The product's exact name, any case, e.g. \"Oak Office Desk\"."),
  quantity: z.number().int().min(1).max(MAX_QUANTITY).describe("Whole units to ADD to the draft, 1 to 10,000."),
});

// strictObject: an unknown field (a price, a company) is an error, not silently dropped.
export const AddToDraftInput = z
  .strictObject({
    customer: oneLine(254)
      .optional()
      .describe("Who the order is for: the customer's email (best) or exact name, any case. Replaces the draft's customer. Leave out to keep it."),
    lines: z
      .array(DraftLineInput)
      .max(50)
      .optional()
      .describe("Products and quantities to add. A product already in the draft gets this many more. Prices come later, from the catalog."),
    order_date: z.iso
      .date()
      .optional()
      .describe("The order's date, YYYY-MM-DD, from 2000-01-01 up to today. Leave out to keep the draft's date (or today)."),
  })
  .superRefine((v, ctx) => {
    if (!v.customer && !v.lines?.length && !v.order_date) {
      ctx.addIssue({ code: "custom", message: "Give a customer, at least one line, or an order_date to add to the draft." });
    }
    const seen = new Set<string>();
    v.lines?.forEach((line, i) => {
      const key = line.product.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({ code: "custom", path: ["lines", i, "product"], message: `"${line.product}" appears more than once. Add up the quantities.` });
      }
      seen.add(key);
    });
    if (v.order_date && (v.order_date < "2000-01-01" || v.order_date > todayUtc())) {
      ctx.addIssue({ code: "custom", path: ["order_date"], message: "order_date must be between 2000-01-01 and today." });
    }
  });

export const EmptyInput = z.strictObject({});

export const DraftOutput = z.object({
  customer: z.string().nullable().describe("The customer's name, or null if not set yet."),
  order_date: z.string().nullable().describe("YYYY-MM-DD, or null for the day the draft is submitted."),
  lines: z.array(z.object({ product: z.string(), quantity: z.number().int() })),
  units: z.number().int(),
  draft_version: z.number().int().describe("Changes on every edit."),
  updated_at: z.string().nullable().describe("When the draft last changed (UTC), or null if it's empty."),
});

export const ClearDraftOutput = orConfirmation(
  z.object({
    cleared: z.literal(true),
    draft_version: z.number().int(),
  }),
);

export const SubmitDraftInput = z.strictObject({ confirmation_token: confirmationToken });

export const ClearDraftInput = z.strictObject({ confirmation_token: confirmationToken });

export const SubmitDraftOutput = CreateOrderOutput.extend({
  draft_version: z.number().int().describe("The version of the draft that was priced (and, if created, saved)."),
  draft_cleared: z.boolean().describe("true once the order is saved and the draft emptied. false in a preview."),
});
