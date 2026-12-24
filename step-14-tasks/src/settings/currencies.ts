import { z } from "zod";

// The reporting currencies a company may choose (company_settings.currency),
// in a module of their own that imports nothing but Zod, so the sales output
// shapes (src/sales/shapes.ts), and through them the widgets, can use it
// without pulling in the Worker's settings code.
export const CURRENCIES = ["PKR", "USD", "EUR", "GBP", "AED", "SAR", "INR", "CNY"] as const;
export type Currency = (typeof CURRENCIES)[number];

// What the sales tools return beside their amounts. A label only: amounts are
// stored as plain numbers, so a company that switches from PKR to USD sees the
// same numbers with a new label; nothing is converted.
export const CurrencyField = z
  .enum(CURRENCIES)
  .describe("The company's reporting currency (ISO 4217), from its settings. A label for every amount here: nothing is converted.");
