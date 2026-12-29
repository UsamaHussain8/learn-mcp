import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { testEmbedder } from "../src/retrieval/embed";
import { embedProductDescriptions } from "../src/retrieval/store";
import { withTenant } from "../src/db/tenant";
import { barLabel, currencyOf, formatMoney } from "../widgets/shared/format";
import salesChartSource from "../widgets/sales-chart/SalesChart.tsx?raw";
import { callConfirmed, callTool, type ToolResult } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Every sales tool labels its amounts with the company's own reporting
// currency (company_settings.currency), never a fixed "PKR": in its text and
// in a `currency` field of its structuredContent. A company that never set a
// currency gets the default, PKR. The label comes only from the caller's own
// company, so two companies on different currencies never see each other's.

type Company = { user: SignedIn; orgId: string };

async function seededCompany(name: string): Promise<Company> {
  const user = await signUpAndConnect(name);
  const orgId = user.claims.org_id as string;
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
  await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) => embedProductDescriptions(db, orgId, testEmbedder));
  return { user, orgId };
}

let usd: Company; // set to USD by its admin
let pkr: Company; // never touches its settings: the default

beforeAll(async () => {
  [usd, pkr] = await Promise.all([seededCompany("Currency USD admin"), seededCompany("Currency default admin")]);
  const saved = await callConfirmed("update_company_settings", { currency: "USD" }, 1, usd.user.accessToken);
  expect(saved.result.isError).toBeFalsy();
});

// One call of each sales tool. create_order is a preview only (nothing is saved).
async function callEverySalesTool(c: Company): Promise<Record<string, ToolResult>> {
  const token = c.user.accessToken;
  const start = (await callTool("start_order", {}, 1, token)).result;
  const choices = start.structuredContent as { customers: { email: string }[]; products: { name: string }[] };
  const [summary, orders, question, products, preview] = await Promise.all([
    callTool("get_sales_summary", { group_by: "month" }, 2, token),
    callTool("list_orders", { limit: 5 }, 3, token),
    callTool("answer_business_question", { question: "top_customers", limit: 3 }, 4, token),
    callTool("find_products", { query: "an office chair", limit: 3 }, 5, token),
    callTool("create_order", { customer: choices.customers[0]!.email, lines: [{ product: choices.products[0]!.name, quantity: 1 }] }, 6, token),
  ]);
  return {
    start_order: start,
    get_sales_summary: summary.result,
    list_orders: orders.result,
    answer_business_question: question.result,
    find_products: products.result,
    create_order: preview.result,
  };
}

const textOf = (r: ToolResult) => r.content.find((c) => c.type === "text")?.text ?? "";

describe("the company's currency on every sales tool", () => {
  it.each([
    ["a company set to USD", () => usd, "USD"],
    ["a company with no settings row (the default)", () => pkr, "PKR"],
  ] as const)("%s sees its own code in each tool's structuredContent and text", async (_label, company, code) => {
    const results = await callEverySalesTool(company());
    expect(Object.keys(results)).toHaveLength(6);
    for (const [tool, result] of Object.entries(results)) {
      expect(result.isError, `${tool}: ${textOf(result)}`).toBeFalsy();
      expect(result.structuredContent?.currency, tool).toBe(code);
      // find_products' text is only the abstain message when nothing matched.
      const abstained = tool === "find_products" && result.structuredContent?.abstained === true;
      if (!abstained) expect(textOf(result), tool).toMatch(new RegExp(`\\b${code}\\b`));
      const other = code === "USD" ? "PKR" : "USD";
      expect(textOf(result), tool).not.toContain(other);
      expect(JSON.stringify(result.structuredContent), tool).not.toContain(`"currency":"${other}"`);
    }
  });

  it("changes the label, not the numbers, when the currency changes", async () => {
    const before = (await callTool("get_sales_summary", { group_by: "month" }, 1, pkr.user.accessToken)).result;
    const admin = await seededCompany("Currency switcher");
    const asPkr = (await callTool("get_sales_summary", { group_by: "month" }, 2, admin.user.accessToken)).result;
    await callConfirmed("update_company_settings", { currency: "EUR" }, 3, admin.user.accessToken);
    const asEur = (await callTool("get_sales_summary", { group_by: "month" }, 4, admin.user.accessToken)).result;
    expect(asPkr.structuredContent?.currency).toBe("PKR");
    expect(asEur.structuredContent?.currency).toBe("EUR");
    const { currency: _a, ...numbersPkr } = asPkr.structuredContent!;
    const { currency: _b, ...numbersEur } = asEur.structuredContent!;
    expect(numbersEur).toEqual(numbersPkr);
    // And the other companies are untouched by this one's change.
    expect((await callTool("get_sales_summary", { group_by: "month" }, 5, pkr.user.accessToken)).result.structuredContent?.currency).toBe(
      before.structuredContent?.currency,
    );
  });
});

describe("the widgets' money formatter", () => {
  it("uses the currency from the tool result, and PKR only when the field is missing", () => {
    expect(currencyOf({ currency: "USD" })).toBe("USD");
    expect(currencyOf({})).toBe("PKR");
    expect(currencyOf({ currency: "not a code" })).toBe("PKR");
    expect(currencyOf(null)).toBe("PKR");
    const usdText = formatMoney(125000, "USD");
    const pkrText = formatMoney(125000, "PKR");
    expect(usdText).toMatch(/125,000/);
    expect(pkrText).toMatch(/125,000/);
    expect(usdText).not.toBe(pkrText);
    expect(formatMoney(125000)).toBe(pkrText);
  });

  // The browser check of step 17 found 168,960 shown as "169K" beside its bar.
  it("writes the whole amount beside a ranked bar, not a short form", () => {
    expect(barLabel(168960, 14.2, "PKR")).toBe(`${formatMoney(168960, "PKR")} · 14.2%`);
    expect(barLabel(168960, 14.2, "PKR")).toMatch(/168,960/);
    expect(barLabel(1179500, 22.1, "PKR")).toMatch(/1,179,500/);
    expect(barLabel(724500, 18.9, "PKR")).not.toMatch(/\d[KM]/);
    // And the chart uses it.
    expect(salesChartSource).toContain("{barLabel(r.revenue, r.share_pct, currency)}");
  });
});
