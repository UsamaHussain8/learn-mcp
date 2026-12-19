import type { Db } from "./client";

// Copies the demo company's sample sales (loaded by migrations 0001 to 0004)
// into a real company, so a person who signs in with that company sees data.
// Used by scripts/seed-company.ts; never called by a tool.

export const DEMO_ORG_ID = "org_demo";

// Better Auth organization IDs are short random strings of letters and digits.
const ORG_ID = /^[A-Za-z0-9_-]{8,64}$/;

export type SeedResult = { copied: boolean; customers: number; products: number; orders: number; orderItems: number };

// Row-level security is forced on every business table (db/migrations/0006),
// for the owner too, so this script must say which company it acts for, the
// same way a tool does: set_config('app.tenant_id', ..., true), for this
// transaction only. A copy needs two companies, so it switches once: it reads
// the demo company's rows, then acts for your company to write them.
// (Neon's console-made owner also has BYPASSRLS and would see every row
// anyway. Setting the company keeps the script correct for an owner without it.)
const TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;

export async function copyDemoCompany(db: Db, orgId: string): Promise<SeedResult> {
  if (!ORG_ID.test(orgId)) throw new Error(`"${orgId}" doesn't look like a company ID from the organization table.`);
  if (orgId === DEMO_ORG_ID) throw new Error("That is the demo company itself; give your own company's ID.");

  await db.query("BEGIN");
  try {
    // 1. Act for the demo company and read its rows, one JSON array per table.
    //    Small: about 360 rows in all.
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [DEMO_ORG_ID]);
    //    The WHERE stays even with row-level security: an owner with
    //    BYPASSRLS (Neon's is one) skips the policy and would read every
    //    company's rows without it.
    const { rows } = await db.query<Record<(typeof TABLES)[number], unknown[] | null>>(
      `SELECT (SELECT json_agg(t) FROM customers t   WHERE t.org_id = $1) AS customers,
              (SELECT json_agg(t) FROM categories t  WHERE t.org_id = $1) AS categories,
              (SELECT json_agg(t) FROM products t    WHERE t.org_id = $1) AS products,
              (SELECT json_agg(t) FROM orders t      WHERE t.org_id = $1) AS orders,
              (SELECT json_agg(t) FROM order_items t WHERE t.org_id = $1) AS order_items`,
      [DEMO_ORG_ID],
    );
    const demo = rows[0]!;

    // 2. Act for your company for the rest of the transaction.
    await db.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);

    // Safe to run twice: a company that already has orders is left alone.
    const existing = await db.query("SELECT 1 FROM orders WHERE org_id = $1 LIMIT 1", [orgId]);
    if (existing.rowCount) {
      await db.query("ROLLBACK");
      return { copied: false, customers: 0, products: 0, orders: 0, orderItems: 0 };
    }

    // The IDs are copied as they are. That's safe because org_id is part of
    // every key: customer 4 of the demo company and customer 4 of yours are
    // different rows. Parents go in before children, so every foreign key
    // holds. Each row gets your org_id; the policy's WITH CHECK refuses any
    // other. Table names come from the fixed list above, never from input.
    const counts: Record<string, number> = {};
    for (const table of TABLES) {
      const inserted = await db.query(
        `INSERT INTO ${table}
         SELECT (jsonb_populate_record(NULL::${table}, row || jsonb_build_object('org_id', $1::text))).*
         FROM jsonb_array_elements($2::jsonb) AS row`,
        [orgId, JSON.stringify(demo[table] ?? [])],
      );
      counts[table] = inserted.rowCount ?? 0;
    }
    await db.query("COMMIT");
    return {
      copied: true,
      customers: counts.customers ?? 0,
      products: counts.products ?? 0,
      orders: counts.orders ?? 0,
      orderItems: counts.order_items ?? 0,
    };
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}
