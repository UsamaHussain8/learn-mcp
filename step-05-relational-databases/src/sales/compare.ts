import type { Db } from "../db/client";
import { DEMO_ORG_ID } from "../db/seed";

// Runs one question against the old flat spreadsheet (staging.flat_sales) and
// against the normalized tables, and reports where the answers differ.
//
// Which company? staging.flat_sales is the sample sheet that migrations
// 0001 to 0004 normalized into the demo company (org_demo). It has no org_id
// and holds no customer's real data. So both sides of the comparison are the
// demo company's: the same facts in two designs. The caller's own company is
// never read here, and no other company's either, so the answer is the same
// for everyone and nothing can leak between companies.

export const COMPARE_QUESTIONS = ["customers_per_city", "revenue_by_city", "units_by_product", "total_revenue"] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

// One number per key on each side. null means the flat sheet can't compute it.
type Pair = { key: string; value: number | null };

// A cell that holds a single plain number, as opposed to "42000.00, 18500.00".
const PRICE_OK = "f.unit_price ~ '^\\d+(\\.\\d+)?$' AND f.quantity ~ '^\\d+$'";

const QUERIES: Record<CompareQuestion, { about: string; flat: string; normalized: string }> = {
  customers_per_city: {
    about: "How many customers are in each city?",
    flat: `SELECT f.customer_city AS key, count(DISTINCT f.customer_email)::float8 AS value
           FROM staging.flat_sales f GROUP BY 1`,
    normalized: `SELECT city AS key, count(*)::float8 AS value FROM customers WHERE org_id = $1 GROUP BY 1`,
  },
  revenue_by_city: {
    about: "How much revenue came from each city?",
    flat: `SELECT f.customer_city AS key,
                  round(sum(CASE WHEN ${PRICE_OK} THEN f.unit_price::numeric * f.quantity::int END), 2)::float8 AS value
           FROM staging.flat_sales f GROUP BY 1`,
    normalized: `SELECT cu.city AS key, round(sum(i.quantity * i.unit_price), 2)::float8 AS value
                 FROM orders o JOIN customers cu USING (org_id, customer_id) JOIN order_items i USING (org_id, order_id)
                 WHERE o.org_id = $1 GROUP BY 1`,
  },
  units_by_product: {
    about: "How many units of each product were sold?",
    flat: `SELECT f.product_name AS key,
                  sum(CASE WHEN f.quantity ~ '^\\d+$' THEN f.quantity::int END)::float8 AS value
           FROM staging.flat_sales f GROUP BY 1`,
    normalized: `SELECT p.name AS key, sum(i.quantity)::float8 AS value
                 FROM order_items i JOIN products p USING (org_id, product_id)
                 WHERE i.org_id = $1 GROUP BY 1`,
  },
  total_revenue: {
    about: "What was the total revenue?",
    flat: `SELECT 'total' AS key, round(sum(CASE WHEN ${PRICE_OK} THEN f.unit_price::numeric * f.quantity::int END), 2)::float8 AS value
           FROM staging.flat_sales f`,
    normalized: `SELECT 'total' AS key, round(sum(quantity * unit_price), 2)::float8 AS value
                 FROM order_items WHERE org_id = $1`,
  },
};

export type Difference = { key: string; flat: number | null; normalized: number | null };
export type Comparison = {
  question: CompareQuestion;
  about: string;
  dataset: string;
  flat: Pair[];
  normalized: Pair[];
  differences: Difference[];
  anomalies: string[];
};

export async function compareDesigns(db: Db, question: CompareQuestion): Promise<Comparison> {
  const q = QUERIES[question];
  const flat = (await db.query<Pair>(`${q.flat} ORDER BY 1`)).rows;
  const normalized = (await db.query<Pair>(`${q.normalized} ORDER BY 1`, [DEMO_ORG_ID])).rows;

  const keys = [...new Set([...flat, ...normalized].map((p) => p.key))].sort();
  const valueOf = (pairs: Pair[], key: string) => pairs.find((p) => p.key === key)?.value ?? null;
  const differences = keys
    .map((key) => ({ key, flat: valueOf(flat, key), normalized: valueOf(normalized, key) }))
    .filter((d) => d.flat !== d.normalized);

  return {
    question,
    about: q.about,
    dataset: `The sample spreadsheet and the same data normalized, both in the demo company (${DEMO_ORG_ID}).`,
    flat,
    normalized,
    differences,
    anomalies: await findAnomalies(db),
  };
}

// The problems in the flat sheet that explain the differences, found with one
// fixed query (one round trip to the database, which matters when it is far
// away). The normalized tables can't have these problems, because their keys
// and constraints don't allow them.
async function findAnomalies(db: Db): Promise<string[]> {
  const { rows } = await db.query<{
    lists: { line_no: number; product_name: string }[] | null;
    cities: { customer_name: string; cities: string }[] | null;
    categories: { product_name: string; categories: string }[] | null;
    sold_once: string[] | null;
  }>(`
    SELECT
      (SELECT json_agg(json_build_object('line_no', line_no, 'product_name', product_name) ORDER BY line_no)
       FROM staging.flat_sales WHERE product_name ~ '[,;/]') AS lists,
      (SELECT json_agg(json_build_object('customer_name', customer_name, 'cities', cities) ORDER BY customer_name)
       FROM (SELECT customer_name, string_agg(DISTINCT customer_city, ', ') AS cities
             FROM staging.flat_sales GROUP BY customer_name HAVING count(DISTINCT customer_city) > 1) AS c) AS cities,
      (SELECT json_agg(json_build_object('product_name', product_name, 'categories', categories) ORDER BY product_name)
       FROM (SELECT product_name, string_agg(DISTINCT product_category, ', ') AS categories
             FROM staging.flat_sales GROUP BY product_name HAVING count(DISTINCT product_category) > 1) AS p) AS categories,
      (SELECT json_agg(product_name ORDER BY product_name)
       FROM (SELECT product_name FROM staging.flat_sales WHERE product_name !~ '[,;/]'
             GROUP BY product_name HAVING count(DISTINCT order_id) = 1) AS s) AS sold_once`);
  const found = rows[0]!;
  const anomalies: string[] = [];

  const lists = found.lists ?? [];
  if (lists.length) {
    anomalies.push(
      `${lists.length} row(s) put several products in one cell (breaks 1NF), so their units and revenue can't be added up: ` +
        lists.map((r) => `row ${r.line_no} "${r.product_name}"`).join("; ") + ".",
    );
  }
  for (const r of found.cities ?? []) {
    anomalies.push(
      `Update anomaly: ${r.customer_name} appears with ${r.cities}, because the city is copied onto every order line ` +
        `and only some copies were changed (breaks 3NF). The normalized customers table stores one city per customer.`,
    );
  }
  for (const r of found.categories ?? []) {
    anomalies.push(`${r.product_name} is filed under ${r.categories} on different rows.`);
  }
  const soldOnce = found.sold_once ?? [];
  if (soldOnce.length) {
    anomalies.push(
      `Delete anomaly risk: ${soldOnce.join(", ")} appear(s) on a single order. ` +
        `Deleting that order would remove the product's price and category from the sheet entirely.`,
    );
  }
  return anomalies;
}
