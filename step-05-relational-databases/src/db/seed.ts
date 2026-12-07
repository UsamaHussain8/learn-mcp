import type { Db } from "./client";

// Copies the demo company's sample sales (loaded by migrations 0001 to 0004)
// into a real company, so a person who signs in with that company sees data.
// Used by scripts/seed-company.ts; never called by a tool.

export const DEMO_ORG_ID = "org_demo";

// Better Auth organization IDs are short random strings of letters and digits.
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type SeedResult = { copied: boolean; customers: number; products: number; orders: number; orderItems: number };

export async function copyDemoCompany(db: Db, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID from the organization table.`);
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; give your own company's ID.");

  await db.query("BEGIN");
  try {
    // Safe to run twice: a company that already has orders is left alone.
    const existing = await db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [orgId]);
    if (existing.rowCount) {
      await db.query("ROLLBACK");
      return { copied: false, customers: 0, products: 0, orders: 0, orderItems: 0 };
    }

    // The IDs are copied as they are. That's safe because org_id is part of
    // every key: customer 4 of the demo company and customer 4 of yours are
    // different rows. Parents go in before children, so every foreign key holds.
    const customers = await db.query(
      `INSERT INTO customers (org_id, customer_id, name, email, city)
       SELECT $1, customer_id, name, email, city FROM customers WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID],
    );
    await db.query(
      `INSERT INTO categories (org_id, category_id, name)
       SELECT $1, category_id, name FROM categories WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID],
    );
    const products = await db.query(
      `INSERT INTO products (org_id, product_id, category_id, name, list_price)
       SELECT $1, product_id, category_id, name, list_price FROM products WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID],
    );
    const orders = await db.query(
      `INSERT INTO orders (org_id, order_id, customer_id, order_date)
       SELECT $1, order_id, customer_id, order_date FROM orders WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID],
    );
    const orderItems = await db.query(
      `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
       SELECT $1, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $2`,
      [orgId, DEMO_ORG_ID],
    );
    await db.query("COMMIT");
    return {
      copied: true,
      customers: customers.rowCount ?? 0,
      products: products.rowCount ?? 0,
      orders: orders.rowCount ?? 0,
      orderItems: orderItems.rowCount ?? 0,
    };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
