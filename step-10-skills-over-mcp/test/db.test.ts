import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { type Db, withDb } from "../src/db/client";
import { applyMigrations, MigrationError, type Migration } from "../src/db/migrations";
import { withTenant } from "../src/db/tenant";
import { copyDemoCompany, DEMO_ORG_ID } from "../src/db/seed";

// These run inside workerd against this run's own Postgres (vitest.config.ts),
// so they prove the Worker itself can reach Postgres with pg.

describe("withDb", () => {
  it("connects from the Workers runtime through the HYPERDRIVE binding and runs a query", async () => {
    const row = await withDb(env.HYPERDRIVE.connectionString, async (db) => (await db.query<{ answer: number }>("SELECT 41 + 1 AS answer")).rows[0]);
    expect(row?.answer).toBe(42);
  });

  it("turns a dropped connection into a normal error instead of crashing", async () => {
    const work = withDb(env.TEST_OWNER_DATABASE_URL, async (db) => {
      // Another connection kills ours, the way an idle Neon compute or a
      // network blip would. The error listener in withDb logs it; our query
      // then fails as an ordinary rejected promise we can handle.
      const { rows } = await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await withDb(env.TEST_OWNER_DATABASE_URL, (other) => other.query("SELECT pg_terminate_backend($1)", [rows[0]!.pid]));
      return db.query("SELECT 1");
    });
    await expect(work).rejects.toThrow();
  });
});

// Each test works in its own empty schema, so it never sees the real
// migrations or another test's tables.
async function inFreshSchema<T>(work: (db: Db) => Promise<T>): Promise<T> {
  const schema = `runner_test_${crypto.randomUUID().replaceAll("-", "")}`;
  return withDb(env.TEST_OWNER_DATABASE_URL, async (db) => {
    await db.query(`CREATE SCHEMA ${schema}`);
    await db.query(`SET search_path TO ${schema}`);
    try {
      return await work(db);
    } finally {
      await db.query(`DROP SCHEMA ${schema} CASCADE`);
    }
  });
}

const first: Migration = { name: "0001_create_regions.sql", sql: "CREATE TABLE regions (code text PRIMARY KEY, name text NOT NULL);" };
const second: Migration = { name: "0002_seed_regions.sql", sql: "INSERT INTO regions VALUES ('PK-SD', 'Sindh'), ('PK-PB', 'Punjab');" };

describe("applyMigrations", () => {
  it("applies files in number order, whatever order they are given in, and records them", async () => {
    await inFreshSchema(async (db) => {
      const result = await applyMigrations(db, [second, first]);
      expect(result.applied).toEqual([first.name, second.name]);
      const recorded = await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name");
      expect(recorded.rows.map((r) => r.name)).toEqual([first.name, second.name]);
      expect((await db.query("SELECT * FROM regions")).rowCount).toBe(2);
    });
  });

  it("runs each file only once", async () => {
    await inFreshSchema(async (db) => {
      await applyMigrations(db, [first, second]);
      const again = await applyMigrations(db, [first, second]);
      expect(again).toEqual({ applied: [], skipped: [first.name, second.name] });
      expect((await db.query("SELECT * FROM regions")).rowCount).toBe(2);
    });
  });

  it("refuses a migration that was edited after it ran", async () => {
    await inFreshSchema(async (db) => {
      await applyMigrations(db, [first]);
      const edited = { ...first, sql: first.sql.replace("name text", "label text") };
      await expect(applyMigrations(db, [edited])).rejects.toThrow(/has changed since it ran/);
    });
  });

  it("rolls a failing file back completely and keeps the ones before it", async () => {
    await inFreshSchema(async (db) => {
      const broken: Migration = {
        name: "0002_broken.sql",
        sql: "CREATE TABLE cities (name text PRIMARY KEY); INSERT INTO no_such_table VALUES (1);",
      };
      await expect(applyMigrations(db, [first, broken])).rejects.toThrow(MigrationError);
      const recorded = await db.query<{ name: string }>("SELECT name FROM schema_migrations");
      expect(recorded.rows.map((r) => r.name)).toEqual([first.name]);
      // The CREATE TABLE in the failed file was undone with the rest of it.
      expect((await db.query("SELECT to_regclass('cities') AS t")).rows[0]).toEqual({ t: null });
    });
  });

  it("refuses badly named or duplicate-numbered files before touching the database", async () => {
    await inFreshSchema(async (db) => {
      await expect(applyMigrations(db, [{ name: "create_things.sql", sql: "" }])).rejects.toThrow(/named like 0001_/);
      await expect(applyMigrations(db, [first, { ...second, name: "0001_other.sql" }])).rejects.toThrow(/same number/);
      expect((await db.query("SELECT to_regclass('schema_migrations') AS t")).rows[0]).toEqual({ t: null });
    });
  });
});

// The real migrations were applied to this run's database by vitest.config.ts.
describe("0001_flat_sales", () => {
  it("loads a year of order lines into staging.flat_sales, messy cells included", async () => {
    const stats = await withDb(env.TEST_OWNER_DATABASE_URL, async (db) => {
      const { rows } = await db.query<{ lines: number; orders: number; first: string; last: string; multi: number }>(`
        SELECT count(*)::int AS lines, count(DISTINCT order_id)::int AS orders,
               min(order_date)::text AS first, max(order_date)::text AS last,
               count(*) FILTER (WHERE product_name ~ '[,;/]')::int AS multi
        FROM staging.flat_sales`);
      return rows[0];
    });
    expect(stats).toEqual({ lines: 208, orders: 124, first: "2026-01-01", last: expect.stringMatching(/^2026-12-/), multi: 4 });
  });
});

// Migrations 0002 to 0004 normalize the sheet into the demo company.
// Row-level security is forced on these tables (0006), so even the owner
// reads them acting for one company, the way the scripts do.
describe("the normalized tables", () => {
  const DEMO = "org_demo";
  const asOwnerFor = <T>(orgId: string, work: (db: Db) => Promise<T>) => withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);

  it("hold every order line once, with one city per customer", async () => {
    await asOwnerFor(DEMO, async (db) => {
      const { rows } = await db.query<Record<string, number>>(
        `SELECT (SELECT count(*)::int FROM customers   WHERE org_id = $1) AS customers,
                (SELECT count(*)::int FROM categories  WHERE org_id = $1) AS categories,
                (SELECT count(*)::int FROM products    WHERE org_id = $1) AS products,
                (SELECT count(*)::int FROM orders      WHERE org_id = $1) AS orders,
                (SELECT count(*)::int FROM order_items WHERE org_id = $1) AS order_items`,
        [DEMO],
      );
      // 208 sheet rows, 4 of which held two products each: 212 order lines.
      expect(rows[0]).toEqual({ customers: 12, categories: 4, products: 14, orders: 124, order_items: 212 });

      const city = await db.query("SELECT city FROM customers WHERE org_id = $1 AND email = 'info@datadarbar.example'", [DEMO]);
      expect(city.rows).toEqual([{ city: "Islamabad" }]);
    });
  });

  it("keep the year's revenue exactly as the sheet had it", async () => {
    await asOwnerFor(DEMO, async (db) => {
      const { rows } = await db.query<{ sheet: string; normalized: string }>(
        `SELECT (SELECT sum(unit_price * quantity) FROM staging.sales_1nf WHERE org_id = $1)::text AS sheet,
                (SELECT sum(unit_price * quantity) FROM order_items      WHERE org_id = $1)::text AS normalized`,
        [DEMO],
      );
      expect(rows[0]!.normalized).toBe(rows[0]!.sheet);
    });
  });

  it("keep the price paid when the catalog price changes", async () => {
    await asOwnerFor(DEMO, async (db) => {
      const { rows } = await db.query<{ list_price: string; paid: string[] }>(
        `SELECT p.list_price, array_agg(DISTINCT i.unit_price::text ORDER BY i.unit_price::text) AS paid
         FROM products p JOIN order_items i USING (org_id, product_id)
         WHERE p.org_id = $1 AND p.name = 'Oak Office Desk'
         GROUP BY p.list_price`,
        [DEMO],
      );
      expect(rows[0]).toEqual({ list_price: "45500.00", paid: ["42000.00", "45500.00"] });
    });
  });

  it("refuse an order line that points at another company's order", async () => {
    // Acting for company B, inside a transaction that never commits: the
    // final INSERT fails, and inTenant rolls everything back.
    const attempt = asOwnerFor("org_b_for_test", async (db) => {
      // Company B has product 1 of its own, but no order 1001: that order is the demo company's.
      await db.query("INSERT INTO categories (org_id, category_id, name) VALUES ('org_b_for_test', 1, 'Lighting')");
      await db.query("INSERT INTO products (org_id, product_id, category_id, name, list_price) VALUES ('org_b_for_test', 1, 1, 'Lamp', 10)");
      await db.query("INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_b_for_test', 1001, 1, 1, 10)");
    });
    await expect(attempt).rejects.toThrow(/foreign key/);
  });

  it("enforce NOT NULL, CHECK and UNIQUE", async () => {
    const attempts: [string, RegExp][] = [
      ["INSERT INTO products (org_id, category_id, name, list_price) VALUES ('org_demo', 1, 'Free Desk', -1)", /check constraint/],
      ["INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ('org_demo', 1001, 3, 0, 10)", /check constraint/],
      ["INSERT INTO customers (org_id, name, email, city) VALUES ('org_demo', 'Copy', 'orders@ahmedtraders.example', 'Karachi')", /unique constraint/],
      ["INSERT INTO customers (org_id, name, email, city) VALUES ('org_demo', 'Shouty', 'SALES@SHOUT.example', 'Lahore')", /check constraint/],
      ["INSERT INTO orders (org_id, order_id, customer_id) VALUES ('org_demo', 9999, 1)", /not-null constraint/],
    ];
    for (const [sql, error] of attempts) {
      await expect(asOwnerFor(DEMO, (db) => db.query(sql)), sql).rejects.toThrow(error);
    }
    // The same email is fine in another company: UNIQUE is per company.
    // (Thrown on purpose afterwards, so the row is rolled back, not kept.)
    const sameEmail = asOwnerFor("org_c_for_test", async (db) => {
      await db.query("INSERT INTO customers (org_id, name, email, city) VALUES ('org_c_for_test', 'Ahmed Traders', 'orders@ahmedtraders.example', 'Karachi')");
      throw new Error("inserted fine, now roll back");
    });
    await expect(sameEmail).rejects.toThrow("inserted fine, now roll back");
  });
});

describe("copyDemoCompany", () => {
  it("copies the demo data into a company once, and refuses the demo company itself", async () => {
    await withDb(env.TEST_OWNER_DATABASE_URL, async (db) => {
      const org = `seedtest${crypto.randomUUID().slice(0, 8)}`;
      expect(await copyDemoCompany(db, org)).toEqual({ copied: true, customers: 12, products: 14, orders: 124, orderItems: 212 });
      expect((await copyDemoCompany(db, org)).copied).toBe(false);
      await expect(copyDemoCompany(db, DEMO_ORG_ID)).rejects.toThrow(/demo company itself/);
      await expect(copyDemoCompany(db, "x'; DROP TABLE orders; --")).rejects.toThrow(/doesn't look like/);
    });
  });
});
