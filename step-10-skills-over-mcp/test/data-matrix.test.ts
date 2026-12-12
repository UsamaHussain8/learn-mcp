import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, withDb } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { BUSINESS_TABLES } from "../src/sales/schema";
import { QUESTION_NAMES } from "../src/sales/questions";
import { callTool } from "./mcp";
import { MARK_EMAIL, mentionsB, type TwoCompanies, twoCompanies } from "./two-companies";

// The data matrix (book lesson 19.12). Company A, through the connector role
// the Worker uses, tries every business table and every tool against company
// B's rows, and must find none of them, while still finding all of its own.
// The planted bugs this must catch are recorded in NOTES.md.

let co: TwoCompanies;
let ownCounts: Record<string, number>;
beforeAll(async () => {
  co = await twoCompanies();
  // What A should see: its own row counts, read by the owner acting for A.
  ownCounts = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: co.aOrg }, async (db) => {
    const counts: Record<string, number> = {};
    for (const table of BUSINESS_TABLES) {
      const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [co.aOrg]);
      counts[table] = rows[0]!.n;
    }
    return counts;
  });
});

// As the connector, acting for company A, in a transaction that is always
// rolled back, so the matrix never changes the data it tests.
async function asA<T>(work: (db: Db) => Promise<T>): Promise<T> {
  let result: T | undefined;
  const rollback = new Error("roll back");
  await withTenant(env.HYPERDRIVE.connectionString, { orgId: co.aOrg }, async (db) => {
    result = await work(db);
    throw rollback;
  }).catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
  return result as T;
}

// A row of company B's for each table, to try to write as company A. Every
// key it points at exists in B, so only row-level security can refuse it.
const B_ROW: Record<(typeof BUSINESS_TABLES)[number], { sql: string; params: (b: string) => unknown[] }> = {
  customers: { sql: "INSERT INTO customers (org_id, name, email, city) VALUES ($1, 'Planted', 'planted@b.example', 'Lahore')", params: (b) => [b] },
  categories: { sql: "INSERT INTO categories (org_id, name) VALUES ($1, 'Planted')", params: (b) => [b] },
  products: {
    sql: "INSERT INTO products (org_id, category_id, name, list_price) VALUES ($1, 1, 'Planted', 1)",
    params: (b) => [b],
  },
  orders: { sql: "INSERT INTO orders (org_id, order_id, customer_id, order_date) VALUES ($1, 999999, 1, '2026-06-01')", params: (b) => [b] },
  order_items: {
    sql: `INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
          VALUES ($1, 1001, 1, 1, 1)`,
    params: (b) => [b],
  },
};

describe.each(BUSINESS_TABLES)("table %s, as company A", (table) => {
  it("shows all of A's rows and none of B's", async () => {
    const { rows } = await asA((db) =>
      db.query(`SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [co.aOrg]),
    );
    expect(rows[0]).toEqual({ total: ownCounts[table], others: 0 });
    expect(ownCounts[table]).toBeGreaterThan(0);
  });

  it("finds nothing even when a query asks for B by name", async () => {
    const { rows } = await asA((db) => db.query(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [co.bOrg]));
    expect(rows[0].n).toBe(0);
  });

  it("can't insert a row for B", async () => {
    const row = B_ROW[table];
    await expect(asA((db) => db.query(row.sql, row.params(co.bOrg)))).rejects.toThrow(/row-level security policy/);
  });

  it("can't move one of A's rows to B", async () => {
    await expect(
      asA((db) => db.query(`UPDATE ${table} SET org_id = $1 WHERE ctid = (SELECT ctid FROM ${table} LIMIT 1)`, [co.bOrg])),
    ).rejects.toThrow(/row-level security policy/);
  });

  it("can't update or delete B's rows", async () => {
    const changed = await asA(async (db) => {
      const updated = await db.query(`UPDATE ${table} SET org_id = org_id WHERE org_id = $1`, [co.bOrg]);
      const deleted = await db.query(`DELETE FROM ${table} WHERE org_id = $1`, [co.bOrg]);
      return [updated.rowCount, deleted.rowCount];
    });
    expect(changed).toEqual([0, 0]);
  });

  it("with no company set, sees nothing and can write nothing", async () => {
    const { rows } = await withDb(env.HYPERDRIVE.connectionString, (db) => db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`));
    expect(rows[0]!.n).toBe(0);
    const row = B_ROW[table];
    await expect(withDb(env.HYPERDRIVE.connectionString, (db) => db.query(row.sql, row.params(co.aOrg)))).rejects.toThrow(
      /row-level security policy/,
    );
  });
});

describe("every tool, as company A", () => {
  const call = async (name: string, args: Record<string, unknown> = {}, id = 1) => {
    const reply = await callTool(name, args, id, co.a.accessToken);
    expect(reply.result.isError, `${name} ${JSON.stringify(reply.result.content)}`).toBeFalsy();
    expect(mentionsB(reply.result), `${name} returned company B's data`).toBe(false);
    return reply.result.structuredContent!;
  };

  it("describe_schema counts only A's rows", async () => {
    const out = (await call("describe_schema")) as { tables: { table: string; rowsInYourCompany: number }[] };
    for (const t of out.tables) expect(t.rowsInYourCompany, t.table).toBe(ownCounts[t.table]);
  });

  it("answer_business_question answers all ten from A's data", async () => {
    // The ten questions are independent, so they run side by side. One after
    // another they took over 30 seconds on a PC far from Neon, because each
    // call opens its own database connections.
    const answers = await Promise.all(QUESTION_NAMES.map((question, i) => call("answer_business_question", { question, limit: 50 }, i + 1)));
    const top = answers[QUESTION_NAMES.indexOf("top_customers")] as { rows: unknown[] };
    expect(top.rows.length).toBeGreaterThan(0);
  });

  it("list_orders pages through A's orders only", async () => {
    let cursor: string | null = null;
    let seen = 0;
    do {
      const page = (await call("list_orders", { limit: 50, ...(cursor ? { cursor } : {}) })) as {
        orders: unknown[];
        matching_orders: number;
        next_cursor: string | null;
      };
      expect(page.matching_orders).toBe(ownCounts.orders);
      seen += page.orders.length;
      cursor = page.next_cursor;
    } while (cursor);
    expect(seen).toBe(ownCounts.orders);
  });

  it("get_sales_summary totals A's sales only", async () => {
    const groups = ["month", "product", "customer"];
    const summaries = await Promise.all(groups.map((group_by) => call("get_sales_summary", { group_by, top: 36 })));
    summaries.forEach((s, i) => expect((s as { totals: { orders: number } }).totals.orders, groups[i]).toBe(ownCounts.orders));
  });

  it("create_order can't find B's customers or products, and says so exactly as for ones that don't exist", async () => {
    const order = (customer: string, product: string) =>
      callTool("create_order", { customer, lines: [{ product, quantity: 1 }] }, 1, co.a.accessToken);

    const bCustomer = await order(`${MARK_EMAIL}info@datadarbar.example`, "Oak Office Desk");
    const nobody = await order("nobody@nowhere.example", "Oak Office Desk");
    expect(bCustomer.result.isError).toBe(true);
    expect(bCustomer.result.content[0]!.text).toBe(nobody.result.content[0]!.text.replace("nobody@nowhere.example", `${MARK_EMAIL}info@datadarbar.example`));

    const bProduct = await order("info@datadarbar.example", "Zz-B Oak Office Desk");
    const noProduct = await order("info@datadarbar.example", "Zz-Q Oak Office Desk");
    expect(bProduct.result.content[0]!.text).toBe(noProduct.result.content[0]!.text.replace("Zz-Q", "Zz-B"));
  });

  it("left B's data exactly as it was", async () => {
    const { rows } = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: co.bOrg }, (db) =>
      db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [co.bOrg]),
    );
    expect(rows[0]!.n).toBe(ownCounts.orders);
  });
});
