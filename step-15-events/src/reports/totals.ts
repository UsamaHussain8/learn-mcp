import { type OrdersPage, REPORT_LIMITS, type ReportTotals } from "./params";

// The "compute totals" step's work: plain arithmetic over the pages the
// "read orders page N" steps saved. No database, no clock, no randomness, so
// the same pages always give exactly the same totals. That is what makes the
// step safe to run again, and what lets "save report" write the same row on
// a retry.

const cents = (n: number) => Math.round(n) / 100;

type Sum = { orders: Set<number>; units: number; cents: number };
const empty = (): Sum => ({ orders: new Set(), units: 0, cents: 0 });

function add(map: Map<number, Sum>, key: number, order: number, units: number, revenue: number): void {
  let s = map.get(key);
  if (!s) map.set(key, (s = empty()));
  s.orders.add(order);
  s.units += units;
  s.cents += revenue;
}

// Highest revenue first. Ties go to the lower ID, so the order never depends
// on how a Map happened to be filled.
function ranked(map: Map<number, Sum>): [number, Sum][] {
  return [...map.entries()].sort(([a, x], [b, y]) => y.cents - x.cents || a - b);
}

export function computeTotals(year: number, pages: OrdersPage[], toYear: number = year): ReportTotals {
  const overall = empty();
  const months = new Map<number, Sum>();
  const products = new Map<number, Sum>();
  const customers = new Map<number, Sum>();
  const productNames = new Map<number, string>();
  const customerNames = new Map<number, string>();

  for (const page of pages) {
    for (const [id, name] of Object.entries(page.products)) productNames.set(Number(id), name);
    for (const [id, name] of Object.entries(page.customers)) customerNames.set(Number(id), name);
    for (const l of page.lines) {
      overall.orders.add(l.o);
      overall.units += l.q;
      overall.cents += l.r;
      add(months, l.m, l.o, l.q, l.r);
      add(products, l.p, l.o, l.q, l.r);
      add(customers, l.c, l.o, l.q, l.r);
    }
  }

  const byProduct = ranked(products);
  const byCustomer = ranked(customers);
  const otherProducts = byProduct.slice(REPORT_LIMITS.topN);
  const otherCustomers = byCustomer.slice(REPORT_LIMITS.topN);

  return {
    year,
    ...(toYear !== year && { to_year: toYear }),
    overall: { orders: overall.orders.size, units: overall.units, revenue: cents(overall.cents) },
    by_month: Array.from({ length: 12 * (toYear - year + 1) }, (_, i) => {
      const s = months.get(i + 1) ?? empty();
      return { month: `${year + Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, "0")}`, orders: s.orders.size, units: s.units, revenue: cents(s.cents) };
    }),
    by_product: byProduct.slice(0, REPORT_LIMITS.topN).map(([id, s]) => ({
      product_id: id,
      name: productNames.get(id) ?? `Product ${id}`,
      units: s.units,
      revenue: cents(s.cents),
    })),
    other_products: {
      products: otherProducts.length,
      units: otherProducts.reduce((n, [, s]) => n + s.units, 0),
      revenue: cents(otherProducts.reduce((n, [, s]) => n + s.cents, 0)),
    },
    by_customer: byCustomer.slice(0, REPORT_LIMITS.topN).map(([id, s]) => ({
      customer_id: id,
      name: customerNames.get(id) ?? `Customer ${id}`,
      orders: s.orders.size,
      revenue: cents(s.cents),
    })),
    other_customers: {
      customers: otherCustomers.length,
      // An order belongs to one customer, so these orders never overlap.
      orders: otherCustomers.reduce((n, [, s]) => n + s.orders.size, 0),
      revenue: cents(otherCustomers.reduce((n, [, s]) => n + s.cents, 0)),
    },
  };
}
