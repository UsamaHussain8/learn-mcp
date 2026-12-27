import { plain } from "../text";
import type { Db } from "../db/client";

// The query behind create_order: one new order and its lines. It runs inside
// the one transaction forTenant opens (src/db/tenant.ts), so a failure
// part-way, including an OrderInputError thrown here, rolls everything back:
// no order without lines and no line without an order. Like every other query, it never takes SQL from the model,
// and the company is always $1, from the verified token.

export type NewOrder = {
  customer: string; // the customer's email, or their exact name (any case)
  orderDate: string; // YYYY-MM-DD
  lines: { product: string; quantity: number }[]; // exact product names (any case), each once
};

export type CreatedOrder = {
  order_id: number;
  order_date: string;
  customer: string;
  lines: { product: string; quantity: number; unit_price: number; line_total: number }[];
  units: number;
  total: number;
};

// A problem with what was asked for, as opposed to a database failure. The
// message goes to the model as is, so it says what to change.
export class OrderInputError extends Error {}

export type Customer = { customer_id: number; name: string };
export type Product = { product_id: number; name: string; key: string };

export async function findCustomer(db: Db, orgId: string, customer: string): Promise<Customer> {
  const wanted = customer.trim().toLowerCase();
  const { rows } = await db.query<Customer>(
    `SELECT customer_id, name FROM customers
     WHERE org_id = $1 AND (email = $2 OR lower(name) = $2)
     ORDER BY customer_id LIMIT 2`,
    [orgId, wanted],
  );
  // The same words whether the customer doesn't exist or belongs to another
  // company, so the error can't be used to probe other companies.
  if (rows.length === 0) {
    throw new OrderInputError(
      `No customer "${plain(customer)}" was found. Give the customer's email or their exact name; ` +
        "get_sales_summary with group_by customer lists your customers' names.",
    );
  }
  if (rows.length > 1) {
    throw new OrderInputError(`More than one customer is named "${plain(customer)}". Give the customer's email instead.`);
  }
  return rows[0]!;
}

export async function findProducts(db: Db, orgId: string, names: string[]): Promise<Map<string, Product>> {
  const keys = names.map((n) => n.trim().toLowerCase());
  const { rows } = await db.query<Product>(
    "SELECT product_id, name, lower(name) AS key FROM products WHERE org_id = $1 AND lower(name) = ANY($2::text[])",
    [orgId, keys],
  );
  const found = new Map(rows.map((p) => [p.key, p]));
  const missing = names.filter((n) => !found.has(n.trim().toLowerCase()));
  if (missing.length > 0) {
    throw new OrderInputError(
      `No product named ${missing.map((m) => `"${plain(m, 100)}"`).join(", ")} was found. Use exact product names; ` +
        "get_sales_summary with group_by product lists them. Nothing was saved.",
    );
  }
  return found;
}

// Call it inside forTenant (or inTenant): it relies on that transaction.
export async function createOrder(db: Db, orgId: string, order: NewOrder): Promise<CreatedOrder> {
  // Orders are numbered per company (1, 2, 3, ...), not by a database
  // sequence. Two orders created at the same moment would both read the same
  // highest number, so one company's order creation takes turns. The lock is
  // for this transaction only and is released at COMMIT or ROLLBACK, which
  // also makes it safe behind Hyperdrive's transaction-mode pool. Other
  // companies never wait for it.
  await db.query("SELECT pg_advisory_xact_lock(hashtextextended('stockroom:orders:' || $1, 0))", [orgId]);

  const customer = await findCustomer(db, orgId, order.customer);
  const products = await findProducts(db, orgId, order.lines.map((l) => l.product));

  const next = await db.query<{ order_id: number }>(
    "SELECT coalesce(max(order_id), 0) + 1 AS order_id FROM orders WHERE org_id = $1",
    [orgId],
  );
  const orderId = next.rows[0]!.order_id;

  await db.query("INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, $2, $3, $4::date)", [
    orgId,
    orderId,
    customer.customer_id,
    order.orderDate,
  ]);

  // unit_price is COPIED from today's list price, as step 5 designed it: the
  // line keeps the price this customer paid, even when the catalog price
  // changes later. It is read from the database inside this transaction,
  // never taken from the tool's input, so the model can't set a price.
  const ids = order.lines.map((l) => products.get(l.product.trim().toLowerCase())!.product_id);
  const quantities = order.lines.map((l) => l.quantity);
  const lines = await db.query<{ product: string; quantity: number; unit_price: number; line_total: number }>(
    `WITH inserted AS (
       INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, $2, p.product_id, l.quantity, p.list_price
       FROM unnest($3::int[], $4::int[]) AS l(product_id, quantity)
       JOIN products p ON p.org_id = $1 AND p.product_id = l.product_id
       RETURNING product_id, quantity, unit_price
     )
     SELECT p.name AS product, i.quantity, i.unit_price::float8 AS unit_price,
            round(i.quantity * i.unit_price, 2)::float8 AS line_total
     FROM inserted i JOIN products p ON p.org_id = $1 AND p.product_id = i.product_id
     ORDER BY p.name`,
    [orgId, orderId, ids, quantities],
  );
  if (lines.rows.length !== order.lines.length) {
    // Every product was found a moment ago under this transaction, so this
    // should never happen; if it does, save nothing rather than half an order.
    throw new Error("Not every order line was written");
  }

  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    order_id: orderId,
    order_date: order.orderDate,
    customer: customer.name,
    lines: lines.rows,
    units: lines.rows.reduce((s, l) => s + l.quantity, 0),
    total: round2(lines.rows.reduce((s, l) => s + l.line_total, 0)),
  };
}
