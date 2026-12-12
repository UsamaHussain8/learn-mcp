import type { Db } from "../db/client";

// The business tables a company's data lives in. A fixed list: the tool never
// takes a table name from the model, and it never describes the staging
// tables, schema_migrations or anything outside these five.
export const BUSINESS_TABLES = ["customers", "categories", "products", "orders", "order_items"] as const;
type Table = (typeof BUSINESS_TABLES)[number];

export type Column = { name: string; type: string; nullable: boolean };
export type Constraint = { kind: "primary key" | "foreign key" | "unique" | "check"; definition: string };
export type TableDescription = { table: Table; rowsInYourCompany: number; columns: Column[]; constraints: Constraint[] };

const KINDS: Record<string, Constraint["kind"]> = { p: "primary key", f: "foreign key", u: "unique", c: "check" };

// One query, so one round trip: columns, constraints and the caller's row
// counts come back together as JSON.
export async function describeSchema(db: Db, orgId: string): Promise<TableDescription[]> {
  const { rows } = await db.query<{
    columns: { table: Table; name: string; type: string; nullable: boolean }[];
    constraints: { table: Table; contype: string; definition: string }[];
    counts: Record<Table, number>;
  }>(
    `SELECT
       (SELECT json_agg(json_build_object('table', table_name, 'name', column_name, 'type', data_type,
                                          'nullable', is_nullable = 'YES') ORDER BY table_name, ordinal_position)
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = ANY($1)) AS columns,
       -- pg_get_constraintdef turns each key back into readable SQL, such as
       -- "FOREIGN KEY (org_id, customer_id) REFERENCES customers(org_id, customer_id)".
       (SELECT json_agg(json_build_object('table', c.conrelid::regclass::text, 'contype', c.contype,
                                          'definition', pg_get_constraintdef(c.oid))
                        ORDER BY c.conrelid::regclass::text, position(c.contype IN 'pfuc'), c.conname)
        FROM pg_constraint c
        WHERE c.connamespace = 'public'::regnamespace
          AND c.conrelid::regclass::text = ANY($1)
          AND c.contype IN ('p', 'f', 'u', 'c')) AS constraints,
       -- How many rows the CALLER'S company has in each table, never anyone else's.
       json_build_object(
         'customers',   (SELECT count(*) FROM customers   WHERE org_id = $2),
         'categories',  (SELECT count(*) FROM categories  WHERE org_id = $2),
         'products',    (SELECT count(*) FROM products    WHERE org_id = $2),
         'orders',      (SELECT count(*) FROM orders      WHERE org_id = $2),
         'order_items', (SELECT count(*) FROM order_items WHERE org_id = $2)) AS counts`,
    [BUSINESS_TABLES, orgId],
  );
  const { columns, constraints, counts } = rows[0]!;

  return BUSINESS_TABLES.map((table) => ({
    table,
    rowsInYourCompany: counts[table] ?? 0,
    columns: columns.filter((c) => c.table === table).map(({ name, type, nullable }) => ({ name, type, nullable })),
    constraints: constraints
      .filter((c) => c.table === table)
      .map((c) => ({ kind: KINDS[c.contype]!, definition: c.definition })),
  }));
}
