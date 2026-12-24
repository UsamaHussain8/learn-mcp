import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";

// The Worker signs in through HYPERDRIVE as stockroom_connector
// (db/migrations/0005_connector_role.sql). These tests read what that role
// may do from Postgres itself, so a later migration, or a role remade in the
// Neon console, can't quietly give it more.

const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"];

function asConnector<T>(work: Parameters<typeof withDb<T>>[1]): Promise<T> {
  return withDb(env.HYPERDRIVE.connectionString, work);
}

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

  it("has no other administrative power and is not a member of any role", async () => {
    const { rows } = await asConnector((db) =>
      db.query<{ rolcreaterole: boolean; rolcreatedb: boolean; rolreplication: boolean; rolinherit: boolean; memberships: number }>(
        `SELECT rolcreaterole, rolcreatedb, rolreplication, rolinherit,
                (SELECT count(*)::int FROM pg_auth_members m WHERE m.member = r.oid) AS memberships
         FROM pg_roles r WHERE rolname = current_user`,
      ),
    );
    // No memberships means no neon_superuser, and no rights borrowed from another role.
    expect(rows[0]).toEqual({ rolcreaterole: false, rolcreatedb: false, rolreplication: false, rolinherit: false, memberships: 0 });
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
