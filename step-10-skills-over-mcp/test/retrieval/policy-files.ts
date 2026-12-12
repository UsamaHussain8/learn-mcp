// The files in policies/, read at build time: the tests run inside the
// Workers runtime, which has no file system. "?raw" makes Vite import a file
// as its text.
import aCredit from "../../policies/a/credit-terms.md?raw";
import aDiscounts from "../../policies/a/discounts.md?raw";
import aReturns from "../../policies/a/returns.md?raw";
import bCredit from "../../policies/b/credit-terms.md?raw";
import bDiscounts from "../../policies/b/discounts.md?raw";
import bReturns from "../../policies/b/returns.md?raw";

export const POLICY_SETS = {
  a: { "credit-terms.md": aCredit, "discounts.md": aDiscounts, "returns.md": aReturns },
  b: { "credit-terms.md": bCredit, "discounts.md": bDiscounts, "returns.md": bReturns },
} as const satisfies Record<string, Record<string, string>>;
