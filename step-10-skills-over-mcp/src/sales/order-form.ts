import type { Db } from "../db/client";
import { ORDER_FORM_LIMIT, type StartOrderResult } from "./shapes";

// The query behind start_order: what the OrderForm widget needs to let the user
// pick a customer and products. Like every query, $1 is the caller's company
// from the verified token, and row-level security filters the same rows again.
// One extra row is read past the limit only to know whether there are more.

type CustomerRow = { name: string; email: string; city: string };
type ProductRow = { name: string; unit_price: string | number };

export async function orderFormChoices(db: Db, orgId: string): Promise<Omit<StartOrderResult, "suggested" | "currency">> {
  const customers = await db.query<CustomerRow>(
    `SELECT name, email, city FROM customers WHERE org_id = $1 ORDER BY lower(name), customer_id LIMIT $2`,
    [orgId, ORDER_FORM_LIMIT + 1],
  );
  const products = await db.query<ProductRow>(
    `SELECT name, list_price AS unit_price FROM products WHERE org_id = $1 ORDER BY lower(name), product_id LIMIT $2`,
    [orgId, ORDER_FORM_LIMIT + 1],
  );
  return {
    customers: customers.rows.slice(0, ORDER_FORM_LIMIT),
    // numeric comes back from pg as a string; the widget wants a number.
    products: products.rows.slice(0, ORDER_FORM_LIMIT).map((p) => ({ name: p.name, unit_price: Number(p.unit_price) })),
    more_customers: customers.rows.length > ORDER_FORM_LIMIT,
    more_products: products.rows.length > ORDER_FORM_LIMIT,
  };
}
