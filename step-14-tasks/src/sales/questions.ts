import type { Db } from "../db/client";

// The ten business questions the server can answer. Each is a fixed,
// parameterized query: the model picks a question by name and may set a few
// typed values, but it never writes or sends SQL. Every query is filtered by
// $1, the caller's company from the verified token, never by a tool argument.

export const QUESTION_NAMES = [
  "monthly_revenue",
  "top_products",
  "top_customers",
  "revenue_by_category",
  "revenue_by_city",
  "average_order_value",
  "repeat_customers",
  "inactive_customers",
  "products_never_sold",
  "price_changes",
] as const;
export type QuestionName = (typeof QUESTION_NAMES)[number];

export type QuestionInput = { year?: number; limit: number; inactiveDays: number };
export type Row = Record<string, string | number | null>;

type Question = {
  title: string;
  // What the question answers, for the tool description.
  about: string;
  sql: string;
  params: (input: QuestionInput) => unknown[];
};

// Revenue is quantity times the price actually paid (order_items.unit_price),
// never today's list price. Amounts are plain numbers in the company's reporting currency (its settings), rounded to 2 decimals.
// Exported so list_orders and get_sales_summary (src/sales/orders.ts) count
// money exactly the way these questions do.
export const REVENUE = "round(sum(i.quantity * i.unit_price), 2)::float8";
// $2 is an optional year; NULL means every year.
const IN_YEAR = "($2::int IS NULL OR (o.order_date >= make_date($2::int, 1, 1) AND o.order_date < make_date($2::int + 1, 1, 1)))";

export const QUESTIONS: Record<QuestionName, Question> = {
  monthly_revenue: {
    title: "Revenue by month",
    about: "orders and revenue for each month",
    sql: `SELECT to_char(o.order_date, 'YYYY-MM') AS month, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM orders o JOIN order_items i USING (org_id, order_id)
          WHERE o.org_id = $1 AND ${IN_YEAR}
          GROUP BY 1 ORDER BY 1`,
    params: ({ year }) => [year ?? null],
  },
  top_products: {
    title: "Best-selling products by revenue",
    about: "products ranked by revenue, with units sold",
    sql: `SELECT p.name AS product, c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM order_items i
          JOIN orders o USING (org_id, order_id)
          JOIN products p USING (org_id, product_id)
          JOIN categories c USING (org_id, category_id)
          WHERE i.org_id = $1 AND ${IN_YEAR}
          GROUP BY p.name, c.name ORDER BY revenue DESC, product LIMIT $3`,
    params: ({ year, limit }) => [year ?? null, limit],
  },
  top_customers: {
    title: "Biggest customers by revenue",
    about: "customers ranked by how much they bought",
    sql: `SELECT cu.name AS customer, cu.city, count(DISTINCT o.order_id)::int AS orders, ${REVENUE} AS revenue
          FROM orders o
          JOIN customers cu USING (org_id, customer_id)
          JOIN order_items i USING (org_id, order_id)
          WHERE o.org_id = $1 AND ${IN_YEAR}
          GROUP BY cu.name, cu.city ORDER BY revenue DESC, customer LIMIT $3`,
    params: ({ year, limit }) => [year ?? null, limit],
  },
  revenue_by_category: {
    title: "Revenue by product category",
    about: "revenue and units for each category",
    sql: `SELECT c.name AS category, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
          FROM order_items i
          JOIN orders o USING (org_id, order_id)
          JOIN products p USING (org_id, product_id)
          JOIN categories c USING (org_id, category_id)
          WHERE i.org_id = $1 AND ${IN_YEAR}
          GROUP BY c.name ORDER BY revenue DESC`,
    params: ({ year }) => [year ?? null],
  },
  revenue_by_city: {
    title: "Revenue by customer city",
    about: "revenue and customers for each city the customers are in now",
    sql: `SELECT cu.city, count(DISTINCT cu.customer_id)::int AS customers, ${REVENUE} AS revenue
          FROM orders o
          JOIN customers cu USING (org_id, customer_id)
          JOIN order_items i USING (org_id, order_id)
          WHERE o.org_id = $1 AND ${IN_YEAR}
          GROUP BY cu.city ORDER BY revenue DESC`,
    params: ({ year }) => [year ?? null],
  },
  average_order_value: {
    title: "Average order value",
    about: "number of orders, total revenue and the average order value",
    sql: `SELECT count(*)::int AS orders, round(sum(total), 2)::float8 AS revenue, round(avg(total), 2)::float8 AS average_order_value
          FROM (SELECT sum(i.quantity * i.unit_price) AS total
                FROM orders o JOIN order_items i USING (org_id, order_id)
                WHERE o.org_id = $1 AND ${IN_YEAR}
                GROUP BY o.order_id) AS per_order`,
    params: ({ year }) => [year ?? null],
  },
  repeat_customers: {
    title: "Customers who ordered more than once",
    about: "customers with two or more orders, most orders first",
    sql: `SELECT cu.name AS customer, cu.city, count(*)::int AS orders,
                 min(o.order_date)::text AS first_order, max(o.order_date)::text AS last_order
          FROM orders o JOIN customers cu USING (org_id, customer_id)
          WHERE o.org_id = $1 AND ${IN_YEAR}
          GROUP BY cu.name, cu.city HAVING count(*) >= 2
          ORDER BY orders DESC, customer LIMIT $3`,
    params: ({ year, limit }) => [year ?? null, limit],
  },
  inactive_customers: {
    title: "Customers who haven't ordered lately",
    about: "customers whose last order is more than inactive_days days ago (or who never ordered)",
    sql: `SELECT cu.name AS customer, cu.city, max(o.order_date)::text AS last_order,
                 (current_date - max(o.order_date))::int AS days_since_last_order
          FROM customers cu
          LEFT JOIN orders o USING (org_id, customer_id)
          WHERE cu.org_id = $1
          GROUP BY cu.name, cu.city
          HAVING max(o.order_date) IS NULL OR max(o.order_date) < current_date - $2::int
          ORDER BY last_order NULLS FIRST, customer LIMIT $3`,
    params: ({ inactiveDays, limit }) => [inactiveDays, limit],
  },
  products_never_sold: {
    title: "Products with no sales",
    about: "catalog products that have no order lines (in the year, if given)",
    sql: `SELECT p.name AS product, c.name AS category, p.list_price::float8 AS list_price
          FROM products p
          JOIN categories c USING (org_id, category_id)
          WHERE p.org_id = $1 AND NOT EXISTS (
            SELECT 1 FROM order_items i JOIN orders o USING (org_id, order_id)
            WHERE i.org_id = p.org_id AND i.product_id = p.product_id AND ${IN_YEAR})
          ORDER BY product`,
    params: ({ year }) => [year ?? null],
  },
  price_changes: {
    title: "Products sold at more than one price",
    about: "products whose paid price changed, with today's list price and the lowest and highest price paid",
    sql: `SELECT p.name AS product, p.list_price::float8 AS list_price,
                 min(i.unit_price)::float8 AS lowest_paid, max(i.unit_price)::float8 AS highest_paid,
                 count(DISTINCT i.unit_price)::int AS prices_seen
          FROM order_items i
          JOIN orders o USING (org_id, order_id)
          JOIN products p USING (org_id, product_id)
          WHERE i.org_id = $1 AND ${IN_YEAR}
          GROUP BY p.name, p.list_price HAVING count(DISTINCT i.unit_price) > 1
          ORDER BY product`,
    params: ({ year }) => [year ?? null],
  },
};

export async function answerQuestion(db: Db, orgId: string, name: QuestionName, input: QuestionInput): Promise<Row[]> {
  const q = QUESTIONS[name];
  const { rows } = await db.query<Row>(q.sql, [orgId, ...q.params(input)]);
  return rows;
}
