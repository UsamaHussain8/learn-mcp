import type { Db } from "../db/client";
import { REVENUE } from "./questions";

// The queries behind list_orders and get_sales_summary. Like the ten business
// questions, each is a fixed, parameterized query: the model picks filters,
// never SQL. $1 is always the caller's company from the verified token.
//
// Both tools keep their answers small, because everything they return lands in
// the model's context: list_orders returns one page of order headers (no
// order lines), and get_sales_summary returns the top groups plus one
// "everything else" row and the grand totals.

export type OrderFilters = {
  from?: string; // first day to include, YYYY-MM-DD
  to?: string; // last day to include, YYYY-MM-DD
  customer?: string; // part of the customer's name, or their email
  product?: string; // part of a product name: orders with at least one line for it
};

export type OrderRow = { order_id: number; order_date: string; customer: string; city: string; lines: number; units: number; total: number };

// A cursor is where the last page ended, plus a fingerprint of the filters it
// was made with. Opaque to the model: it only ever passes it back.
// It holds no company and no row data. A cursor replayed by another company
// only says "orders before 2026-05-01 #42", and that company's own query still
// runs with its own $1, so it can only ever page through its own orders.
type Position = { d: string; id: number; f: string };

export class CursorError extends Error {}

// Escapes % and _ so "50%" in a search means a literal 50%, not a wildcard.
function likePattern(text: string): string {
  return `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

async function fingerprint(filters: OrderFilters): Promise<string> {
  const canonical = JSON.stringify([filters.from ?? null, filters.to ?? null, filters.customer ?? null, filters.product ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function encodeCursor(position: Position): string {
  return btoa(JSON.stringify(position)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// A real day: 2026-02-31 looks like one, and would make the query fail.
const isDay = (text: string) => !Number.isNaN(Date.parse(`${text}T00:00:00Z`)) && new Date(`${text}T00:00:00Z`).toISOString().slice(0, 10) === text;

function decodeCursor(cursor: string): Position {
  try {
    const json = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
    const value = JSON.parse(json) as Partial<Position>;
    if (typeof value.d === "string" && isDay(value.d) && Number.isInteger(value.id) && value.id! > 0 && value.id! <= 2_147_483_647 && typeof value.f === "string" && /^[0-9a-f]{16}$/.test(value.f)) {
      return value as Position;
    }
  } catch {
    // Falls through to the error below.
  }
  throw new CursorError("That cursor isn't one list_orders made. Leave cursor out to start from the newest order.");
}

// The same WHERE clause for the page and for the count, so they always agree.
// Parameters: $1 company, $2 from, $3 to, $4 customer pattern, $5 customer
// email, $6 product pattern. A NULL filter matches everything.
const MATCHING = `
  o.org_id = $1
  AND ($2::date IS NULL OR o.order_date >= $2::date)
  AND ($3::date IS NULL OR o.order_date <= $3::date)
  AND ($4::text IS NULL OR cu.name ILIKE $4 OR cu.email = $5)
  AND ($6::text IS NULL OR EXISTS (
        SELECT 1 FROM order_items pi JOIN products p USING (org_id, product_id)
        WHERE pi.org_id = o.org_id AND pi.order_id = o.order_id AND p.name ILIKE $6))`;

function filterParams(orgId: string, f: OrderFilters): unknown[] {
  return [
    orgId,
    f.from ?? null,
    f.to ?? null,
    f.customer ? likePattern(f.customer) : null,
    f.customer ? f.customer.trim().toLowerCase() : null,
    f.product ? likePattern(f.product) : null,
  ];
}

export type OrderPage = { orders: OrderRow[]; matching_orders: number; next_cursor: string | null };

export async function listOrders(db: Db, orgId: string, filters: OrderFilters, limit: number, cursor?: string): Promise<OrderPage> {
  const f = await fingerprint(filters);
  let after: Position | null = null;
  if (cursor) {
    after = decodeCursor(cursor);
    if (after.f !== f) {
      throw new CursorError("That cursor came from a search with different filters. Repeat the same filters, or leave cursor out to start again.");
    }
  }

  // Keyset pagination: newest first, ordered by (order_date, order_id), and
  // each page starts strictly after the last row of the previous one. Unlike
  // OFFSET, it never skips or repeats an order when new orders arrive between
  // pages, and page 50 costs the same as page 1. One extra row tells us
  // whether there is a next page.
  const params = [...filterParams(orgId, filters), after?.d ?? null, after?.id ?? null, limit + 1];
  const page = await db.query<OrderRow>(
    `SELECT o.order_id, o.order_date::text AS order_date, cu.name AS customer, cu.city,
            count(*)::int AS lines, sum(i.quantity)::int AS units, ${REVENUE} AS total
     FROM orders o
     JOIN customers cu USING (org_id, customer_id)
     JOIN order_items i USING (org_id, order_id)
     WHERE ${MATCHING}
       AND ($7::date IS NULL OR (o.order_date, o.order_id) < ($7::date, $8::int))
     GROUP BY o.order_id, o.order_date, cu.name, cu.city
     ORDER BY o.order_date DESC, o.order_id DESC
     LIMIT $9`,
    params,
  );
  const count = await db.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM orders o JOIN customers cu USING (org_id, customer_id) WHERE ${MATCHING}`,
    filterParams(orgId, filters),
  );

  const orders = page.rows.slice(0, limit);
  const last = orders.at(-1);
  const more = page.rows.length > limit && last !== undefined;
  return {
    orders,
    matching_orders: count.rows[0]?.n ?? 0,
    next_cursor: more ? encodeCursor({ d: last.order_date, id: last.order_id, f }) : null,
  };
}

// ---------------------------------------------------------------------------

// Defined with the tool's schemas (shapes.ts), so the widget can share them.
export { GROUP_BY, type GroupBy } from "./shapes";
import type { GroupBy } from "./shapes";

export type SummaryRow = { group: string; detail: string | null; orders: number; units: number; revenue: number; share_pct: number };
export type Summary = {
  group_by: GroupBy;
  rows: SummaryRow[];
  // Everything not in rows, so the rows plus this always add up to the totals.
  // null when rows already cover every group. No order count here: one order
  // can hold several products, so orders don't add up across products.
  everything_else: { groups: number; units: number; revenue: number } | null;
  totals: { groups: number; orders: number; units: number; revenue: number };
};

// The same groupings as monthly_revenue, top_products and top_customers in
// questions.ts, over a date range instead of a calendar year. detail is the
// product's category or the customer's city.
const GROUPS: Record<GroupBy, { key: string; detail: string; join: string; order: string }> = {
  month: { key: "to_char(o.order_date, 'YYYY-MM')", detail: "NULL::text", join: "", order: "\"group\" DESC" },
  product: {
    key: "p.name",
    detail: "c.name",
    join: "JOIN products p USING (org_id, product_id) JOIN categories c USING (org_id, category_id)",
    order: "revenue DESC, \"group\"",
  },
  customer: { key: "cu.name", detail: "cu.city", join: "JOIN customers cu USING (org_id, customer_id)", order: "revenue DESC, \"group\"" },
};

// $1 company, $2 from, $3 to.
const IN_RANGE = "o.org_id = $1 AND ($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

export async function salesSummary(
  db: Db,
  orgId: string,
  groupBy: GroupBy,
  range: { from?: string; to?: string },
  top: number,
): Promise<Summary> {
  const g = GROUPS[groupBy];
  const base = [orgId, range.from ?? null, range.to ?? null];

  // Top groups: the biggest by revenue for products and customers, the most
  // recent for months (then shown oldest first, as a time series reads).
  const shown = await db.query<Omit<SummaryRow, "share_pct">>(
    `SELECT ${g.key} AS "group", ${g.detail} AS detail,
            count(DISTINCT o.order_id)::int AS orders, sum(i.quantity)::int AS units, ${REVENUE} AS revenue
     FROM orders o JOIN order_items i USING (org_id, order_id) ${g.join}
     WHERE ${IN_RANGE}
     GROUP BY 1, 2 ORDER BY ${g.order} LIMIT $4`,
    [...base, top],
  );
  const totals = await db.query<Summary["totals"]>(
    `SELECT count(DISTINCT ${g.key})::int AS groups, count(DISTINCT o.order_id)::int AS orders,
            coalesce(sum(i.quantity), 0)::int AS units, coalesce(round(sum(i.quantity * i.unit_price), 2), 0)::float8 AS revenue
     FROM orders o JOIN order_items i USING (org_id, order_id) ${g.join}
     WHERE ${IN_RANGE}`,
    base,
  );
  const t = totals.rows[0] ?? { groups: 0, orders: 0, units: 0, revenue: 0 };

  const rows = shown.rows.map((r) => ({ ...r, share_pct: t.revenue > 0 ? Math.round((r.revenue / t.revenue) * 1000) / 10 : 0 }));
  if (groupBy === "month") rows.reverse();

  const restGroups = t.groups - rows.length;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    group_by: groupBy,
    rows,
    everything_else:
      restGroups > 0
        ? {
            groups: restGroups,
            units: t.units - rows.reduce((s, r) => s + r.units, 0),
            revenue: round2(t.revenue - rows.reduce((s, r) => s + r.revenue, 0)),
          }
        : null,
    totals: t,
  };
}
