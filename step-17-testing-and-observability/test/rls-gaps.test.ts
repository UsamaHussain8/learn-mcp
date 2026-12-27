import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { BUSINESS_TABLES } from "../src/sales/schema";
import { safeLogFields } from "../src/answers/errors";

// Row-level security is on, and the gaps it leaves are closed (book lessons
// 19.8 and 19.10). Each test reads the truth from Postgres itself.

// The business tables, plus the company playbook (step 10): company text that
// the skills show to the model, so it gets exactly the same protection; and
// the imports and import_rows tables (step 12), each company's record of its
// bulk imports and of every line they loaded.
const PROTECTED_TABLES = [...BUSINESS_TABLES, "company_playbook", "imports", "import_rows", "event_outbox", "sales_targets_reached", "audit_log"];

const asConnector = <T>(work: Parameters<typeof withDb<T>>[1]) => withDb(env.HYPERDRIVE.connectionString, work);
const asOwner = <T>(work: Parameters<typeof withDb<T>>[1]) => withDb(env.TEST_OWNER_DATABASE_URL, work);

describe("row-level security", () => {
  it("is enabled and forced on every business table and the playbook, with one company policy for all roles", async () => {
    const { rows } = await asOwner((db) =>
      db.query<{ table: string; enabled: boolean; forced: boolean; roles: string[]; using: string; check: string | null }>(
        `SELECT c.relname AS table, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced,
                p.roles::text[] AS roles, p.qual AS using, p.with_check AS check
         FROM pg_class c JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = c.relname
         WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1)`,
        [PROTECTED_TABLES],
      ),
    );
    expect(rows.map((r) => r.table).sort()).toEqual([...PROTECTED_TABLES].sort()); // exactly one policy each
    for (const r of rows) {
      expect(r, r.table).toMatchObject({ enabled: true, forced: true, roles: ["public"] });
      expect(r.using, r.table).toBe("(org_id = current_setting('app.tenant_id'::text, true))");
      expect(r.check, r.table).toBe(r.using);
    }
  });
});

describe("what row-level security doesn't cover", () => {
  it("the connector can't run any SECURITY DEFINER function", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ fn: string }>(
        `SELECT p.oid::regprocedure::text AS fn
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
         WHERE p.prosecdef
           AND n.nspname NOT IN ('pg_catalog', 'information_schema')
           AND has_schema_privilege(current_user, n.oid, 'USAGE')
           AND has_function_privilege(current_user, p.oid, 'EXECUTE')`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("the connector can't read a view that isn't security_invoker, or any materialized view", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ relation: string; kind: string }>(
        `SELECT c.oid::regclass::text AS relation, c.relkind::text AS kind
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_toast%'
           AND has_schema_privilege(current_user, n.oid, 'USAGE')
           AND has_table_privilege(current_user, c.oid, 'SELECT')
           AND (c.relkind = 'm'
                OR (c.relkind = 'v' AND NOT coalesce('security_invoker=true' = ANY(c.reloptions), false)
                                    AND NOT coalesce('security_invoker=on' = ANY(c.reloptions), false)))`,
      ),
    );
    expect(rows).toEqual([]);
  });

  it("neither the connector nor the owner may TRUNCATE a business table or the playbook", async () => {
    for (const [who, run] of [
      ["connector", asConnector],
      ["owner", asOwner],
    ] as const) {
      const { rows } = await run((db) =>
        db.query<{ t: string }>("SELECT t FROM unnest($1::text[]) AS t WHERE has_table_privilege(current_user, t, 'TRUNCATE')", [
          PROTECTED_TABLES,
        ]),
      );
      expect(rows, who).toEqual([]);
      // And trying it really fails. Inside a transaction that is rolled back,
      // so even if it didn't, no data would be lost.
      await expect(
        run(async (db) => {
          await db.query("BEGIN");
          try {
            await db.query("TRUNCATE order_items");
          } finally {
            await db.query("ROLLBACK");
          }
        }),
        who,
      ).rejects.toThrow(/permission denied/);
    }
  });

  it("keeps row data out of the logs", async () => {
    // A real unique-key error. For a role that bypasses row-level security,
    // Postgres puts the clashing values in its detail ("Key (org_id, email)=
    // (...) already exists"); for other roles it leaves them out.
    const real = await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: "org_demo" }, (db) =>
      db.query("INSERT INTO customers (org_id, name, email, city) VALUES ('org_demo', 'Copy', 'orders@ahmedtraders.example', 'Karachi')"),
    ).catch((e: unknown) => e);
    // The same error with the values in it, whichever role ran it.
    const withValues = Object.assign(new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'), {
      code: "23505",
      detail: "Key (org_id, email)=(org_demo, orders@ahmedtraders.example) already exists.",
      constraint: "customers_org_id_email_key",
      table: "customers",
    });

    for (const err of [real, withValues]) {
      const logged = JSON.stringify(safeLogFields(err));
      expect(logged).not.toContain("ahmedtraders");
      expect(JSON.parse(logged)).toEqual({ code: "23505", constraint: "customers_org_id_email_key", table: "customers" });
    }
  });
});
