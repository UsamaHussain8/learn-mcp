import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { forService } from "../src/db/for-tenant";
import { type Service, SERVICES } from "../src/tenant/services";

// The Worker signs in through HYPERDRIVE as stockroom_connector
// (db/migrations/0005_connector_role.sql). These tests read what that role
// may do from Postgres itself, so a later migration, or a role remade in the
// Neon console, can't quietly give it more.

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"];

function asConnector<T>(work: Parameters<typeof withDb<T>>[1]): Promise<T> {
  return withDb(env.HYPERDRIVE.connectionString, work);
}

const SERVICE_ROLES = Object.values(SERVICES).map((s) => s.dbRole).sort();

describe("the connector role", () => {
  it("is the role the Worker signs in as", async () => {
    const { rows } = await asConnector((db) => db.query<{ user: string }>("SELECT current_user AS user"));
    expect(rows[0]?.user).toBe("stockroom_connector");
  });

  it("has no BYPASSRLS, so row-level security applies to it", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = current_user",
      ),
    );
    // If this fails, the role was given BYPASSRLS (for example, made in the
    // Neon console, which adds neon_superuser). Every policy would be skipped.
    expect(rows[0]?.rolbypassrls).toBe(false);
    expect(rows[0]?.rolsuper).toBe(false);
  });

  it("has no other administrative power, and is a member only of the three smaller service roles", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolinherit: boolean; memberships: string }>(
        `SELECT rolcreaterole, rolcreatedb, rolreplication, rolinherit,
                (SELECT string_agg(g.rolname, ',' ORDER BY g.rolname) FROM pg_auth_members m JOIN pg_roles g ON g.oid = m.roleid WHERE m.member = r.oid) AS memberships
         FROM pg_roles r WHERE rolname = current_user`,
      ),
    );
    // No neon_superuser, and (NOINHERIT) no rights borrowed from the service roles.
    expect(rows[0]).toEqual({ rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolinherit: false, memberships: SERVICE_ROLES.join(",") });
  });

  it("can read and write every business table, but not truncate it", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ table: string; select: boolean; insert: boolean; update: boolean; delete: boolean; truncate: boolean }>(
        `SELECT t AS table,
                has_table_privilege(current_user, t, 'SELECT')   AS select,
                has_table_privilege(current_user, t, 'INSERT')   AS insert,
                has_table_privilege(current_user, t, 'UPDATE')   AS update,
                has_table_privilege(current_user, t, 'DELETE')   AS delete,
                has_table_privilege(current_user, t, 'TRUNCATE') AS truncate
         FROM unnest($1::text[]) AS t`,
        [BUSINESS_TABLES],
      ),
    );
    for (const table of BUSINESS_TABLES) {
      expect(rows.find((r) => r.table === table), table).toEqual({
        table,
        select: true,
        insert: true,
        update: true,
        delete: true,
        truncate: false,
      });
    }
  });

  it("can't change the schema", async () => {
    const attempts = [
      "CREATE TABLE connector_was_here (id int)",
      "ALTER TABLE orders ADD COLUMN note text",
      "DROP TABLE order_items",
      "CREATE SCHEMA connector_schema",
    ];
    for (const sql of attempts) {
      await expect(asConnector((db) => db.query(sql)), sql).rejects.toThrow(/permission denied|must be owner/);
    }
  });

  it("can't read the migration ledger or the staging schema", async () => {
    for (const sql of ["SELECT * FROM schema_migrations", "SELECT * FROM staging.flat_sales"]) {
      await expect(asConnector((db) => db.query(sql)), sql).rejects.toThrow(/permission denied/);
    }
  });
});

// Background work with no person behind it runs as one of these (step 16,
// db/migrations/0019). Written out, so a wider grant fails a test.
describe("the service roles", () => {
  const as = (service: Service, sql: string) => forService(service, { orgId: "org-service-test", database: "HYPERDRIVE" }, (db) => db.query(sql));
  const DENIED = { code: "42501" }; // insufficient_privilege

  it("can't sign in, skip row-level security, or do any administration", async () => {
    const { rows } = await asConnector((db) =>
      db.query("SELECT rolname FROM pg_roles WHERE rolname = ANY($1) AND NOT (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication)", [SERVICE_ROLES]),
    );
    expect(rows).toHaveLength(SERVICE_ROLES.length);
  });

  it("last for one transaction: the next one is the connector again", async () => {
    expect((await as(SERVICES.events, "SELECT current_user AS who")).rows).toEqual([{ who: "stockroom_events" }]);
    expect((await asConnector((db) => db.query("SELECT current_user AS who"))).rows).toEqual([{ who: "stockroom_connector" }]);
  });

  it.each([
    ["events", SERVICES.events, ["SELECT 1 FROM event_outbox", "UPDATE event_outbox SET published_at = now()", "DELETE FROM event_outbox"]],
    ["import records", SERVICES.importRecords, ["SELECT 1 FROM imports", "UPDATE imports SET status = 'refused'", "SELECT 1 FROM import_rows"]],
    ["report records", SERVICES.reportRecords, ["SELECT 1 FROM report_runs", "UPDATE report_runs SET outcome = 'refused', updated_at = now()"]],
  ] as const)("%s: can do its one job", async (_name, service, allowed) => {
    for (const sql of allowed) await expect(as(service, sql), sql).resolves.toBeDefined();
  });

  it.each([
    ["events", SERVICES.events, ["UPDATE event_outbox SET payload = '{}'", "INSERT INTO event_outbox DEFAULT VALUES", "SELECT 1 FROM imports", "SELECT 1 FROM report_runs"]],
    ["import records", SERVICES.importRecords, ["UPDATE imports SET started_by = 'x'", "DELETE FROM import_rows", "UPDATE import_rows SET status = 'done'", "SELECT 1 FROM event_outbox"]],
    ["report records", SERVICES.reportRecords, ["UPDATE report_runs SET requested_by = 'x'", "DELETE FROM report_runs", "SELECT 1 FROM sales_reports", "SELECT 1 FROM imports"]],
  ] as const)("%s: can do nothing else", async (_name, service, refused) => {
    const business = BUSINESS_TABLES.flatMap((t) => [`SELECT 1 FROM ${t}`, `DELETE FROM ${t}`, `INSERT INTO ${t} DEFAULT VALUES`]);
    for (const sql of [...refused, ...business]) await expect(as(service, sql), sql).rejects.toMatchObject(DENIED);
  });
});
