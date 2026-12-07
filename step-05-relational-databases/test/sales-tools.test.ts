import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { copyDemoCompany } from "../src/db/seed";
import { QUESTION_NAMES } from "../src/sales/questions";
import { callTool, rpc } from "./mcp";
import { type SignedIn, signUpAndConnect } from "./oauth";

// Ayesha's company gets the sample data; Bilal's company has none.
let ayesha: SignedIn;
let bilal: SignedIn;
beforeAll(async () => {
  ayesha = await signUpAndConnect("Ayesha");
  bilal = await signUpAndConnect("Bilal");
  await withDb(env.DATABASE_URL, (db) => copyDemoCompany(db, ayesha.claims.org_id as string));
});

type Rows = Record<string, string | number | null>[];

describe("the sales tools", () => {
  it("are listed as read-only", async () => {
    const reply = await rpc<{ tools: { name: string; annotations?: { readOnlyHint?: boolean } }[] }>("tools/list", {}, 1, ayesha.accessToken);
    for (const name of ["describe_schema", "answer_business_question", "compare_designs"]) {
      const tool = reply.result!.tools.find((t) => t.name === name);
      expect(tool?.annotations?.readOnlyHint, name).toBe(true);
    }
  });
});

describe("describe_schema", () => {
  it("describes the five tables with the company in every key, and counts only the caller's rows", async () => {
    const mine = await callTool("describe_schema", {}, 1, ayesha.accessToken);
    expect(mine.result.isError).toBeFalsy();
    const tables = mine.result.structuredContent?.tables as { table: string; rowsInYourCompany: number; constraints: { kind: string; definition: string }[] }[];
    expect(tables.map((t) => t.table)).toEqual(["customers", "categories", "products", "orders", "order_items"]);
    for (const t of tables) {
      const keys = t.constraints.filter((c) => c.kind === "primary key" || c.kind === "foreign key");
      for (const k of keys) expect(k.definition, `${t.table}: ${k.definition}`).toMatch(/^(PRIMARY|FOREIGN) KEY \(org_id,/);
    }
    expect(tables.find((t) => t.table === "orders")?.rowsInYourCompany).toBe(124);

    const theirs = await callTool("describe_schema", {}, 2, bilal.accessToken);
    const empty = theirs.result.structuredContent?.tables as { rowsInYourCompany: number }[];
    expect(empty.every((t) => t.rowsInYourCompany === 0)).toBe(true);
  });
});

describe("answer_business_question", () => {
  it("answers all ten questions", async () => {
    // Ten separate requests, sent at once as a client may send them. One after
    // another, each waiting for its own database connection, they take ten
    // times as long against a remote database.
    const replies = await Promise.all(
      QUESTION_NAMES.map((question, i) => callTool("answer_business_question", { question, year: 2026 }, i + 1, ayesha.accessToken)),
    );
    replies.forEach((reply, i) => {
      expect(reply.result.isError, QUESTION_NAMES[i]).toBeFalsy();
      expect(reply.result.structuredContent?.question).toBe(QUESTION_NAMES[i]);
    });
  });

  it("gives numbers that agree with each other", async () => {
    const ask = (args: Record<string, unknown>, id: number) => callTool("answer_business_question", args, id, ayesha.accessToken);
    const [months, aov, top, prices] = await Promise.all([
      ask({ question: "monthly_revenue", year: 2026 }, 1),
      ask({ question: "average_order_value", year: 2026 }, 2),
      ask({ question: "top_products", limit: 3 }, 3),
      ask({ question: "price_changes" }, 4),
    ]);

    const monthRows = months.result.structuredContent?.rows as Rows;
    expect(monthRows).toHaveLength(12);
    const yearTotal = monthRows.reduce((sum, r) => sum + (r.revenue as number), 0);
    const [summary] = aov.result.structuredContent?.rows as Rows;
    expect(summary?.orders).toBe(124);
    expect(summary?.revenue).toBeCloseTo(yearTotal, 2);

    expect(top.result.structuredContent?.rows).toHaveLength(3);
    expect(prices.result.structuredContent?.rows).toContainEqual(
      expect.objectContaining({ product: "Oak Office Desk", list_price: 45500, lowest_paid: 42000, highest_paid: 45500 }),
    );
  });

  it("answers only from the caller's company", async () => {
    const mine = await callTool("answer_business_question", { question: "top_customers", limit: 50 }, 1, ayesha.accessToken);
    expect(mine.result.structuredContent?.rows).toHaveLength(12);
    const theirs = await callTool("answer_business_question", { question: "top_customers", limit: 50 }, 2, bilal.accessToken);
    expect(theirs.result.structuredContent?.rows).toEqual([]);
  });

  it("refuses anything that isn't one of the ten questions", async () => {
    const sql = await callTool("answer_business_question", { question: "SELECT * FROM customers" }, 1, ayesha.accessToken);
    expect(sql.result.isError).toBe(true);
    const extra = await callTool("answer_business_question", { question: "top_products", limit: 500 }, 2, ayesha.accessToken);
    expect(extra.result.isError).toBe(true);
  });
});

describe("compare_designs", () => {
  it("shows the two cities and the uncountable cells", async () => {
    const reply = await callTool("compare_designs", { question: "customers_per_city" }, 1, bilal.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const result = reply.result.structuredContent as {
      differences: { key: string; flat: number | null; normalized: number | null }[];
      anomalies: string[];
    };
    // The sheet counts Data Darbar in Lahore and in Islamabad.
    expect(result.differences).toContainEqual({ key: "Lahore", flat: 2, normalized: 1 });
    expect(result.anomalies.join(" ")).toMatch(/Data Darbar Stores appears with/);
    expect(result.anomalies.join(" ")).toMatch(/4 row\(s\) put several products in one cell/);
  });

  it("shows revenue the sheet can't add up", async () => {
    const reply = await callTool("compare_designs", { question: "total_revenue" }, 1, ayesha.accessToken);
    const [diff] = reply.result.structuredContent?.differences as { flat: number; normalized: number }[];
    expect(diff!.normalized).toBeGreaterThan(diff!.flat);
  });
});
