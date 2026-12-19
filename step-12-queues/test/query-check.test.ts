import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, withDb } from "../src/db/client";
import { withTenant } from "../src/db/tenant";
import { createOrder } from "../src/sales/create-order";
import { GROUP_BY, listOrders, type OrderFilters, salesSummary } from "../src/sales/orders";
import { answerQuestion, QUESTION_NAMES } from "../src/sales/questions";
import { describeSchema } from "../src/sales/schema";
import { type TwoCompanies, twoCompanies } from "./two-companies";

// The check of the queries themselves (book lesson 19.12). Row-level security
// hides a query's missing "WHERE org_id = $1": the policy filters the rows
// anyway, so the data matrix passes. But that query is one policy mistake, or
// one BYPASSRLS role, away from a leak. So every tool query runs twice for
// company A, with company B's data in the same tables:
//   1. as the Worker runs it: the connector, inside A's transaction;
//   2. as a role that BYPASSES row-level security (the test branch's owner),
//      so only the query's own filter stands between A and B's rows.
// If a query forgot org_id, run 2 counts B's rows too and the answers differ.

let co: TwoCompanies;
beforeAll(async () => {
  co = await twoCompanies();
  const { rows } = await withDb(env.TEST_OWNER_DATABASE_URL, (db) =>
    db.query<{ bypass: boolean }>("SELECT rolbypassrls OR rolsuper AS bypass FROM pg_roles WHERE rolname = current_user"),
  );
  if (!rows[0]?.bypass) {
    throw new Error(
      "The query check needs a test database owner with BYPASSRLS (Neon's owner role has it). " +
        "Without one it can't see what a query would return with no policy behind it.",
    );
  }
});

// Runs work in a transaction that is always rolled back, so create_order's
// writes don't stay, and returns what work returned.
async function rolledBack<T>(db: Db, work: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    return await work();
  } finally {
    await db.query("ROLLBACK");
  }
}

async function bothWays<T>(query: (db: Db, orgId: string) => Promise<T>): Promise<{ withPolicy: T; withoutPolicy: T }> {
  const withPolicy = await withDb(env.HYPERDRIVE.connectionString, (db) =>
    rolledBack(db, async () => {
      await db.query("SELECT set_config('app.tenant_id', $1, true)", [co.aOrg]);
      return query(db, co.aOrg);
    }),
  );
  // No company set: with BYPASSRLS the policy doesn't apply at all.
  const withoutPolicy = await withDb(env.TEST_OWNER_DATABASE_URL, (db) => rolledBack(db, () => query(db, co.aOrg)));
  return { withPolicy, withoutPolicy };
}

async function expectSelfFiltered<T>(name: string, query: (db: Db, orgId: string) => Promise<T>): Promise<void> {
  const { withPolicy, withoutPolicy } = await bothWays(query);
  expect(withoutPolicy, `${name} doesn't filter by org_id itself`).toEqual(withPolicy);
}

describe("every tool query filters by company itself", () => {
  it("describe_schema", async () => {
    await expectSelfFiltered("describeSchema", (db, org) => describeSchema(db, org));
  });

  it.each(QUESTION_NAMES)("answer_business_question: %s", async (question) => {
    await expectSelfFiltered(question, (db, org) => answerQuestion(db, org, question, { year: 2026, limit: 50, inactiveDays: 90 }));
  });

  const filters: OrderFilters[] = [{}, { customer: "data darbar" }, { product: "oak" }, { from: "2026-03-01", to: "2026-05-31" }];
  it.each(filters)("list_orders %j", async (f) => {
    await expectSelfFiltered("listOrders", (db, org) => listOrders(db, org, f, 50));
    // And a second page, through the cursor.
    const first = await withTenant(env.HYPERDRIVE.connectionString, { orgId: co.aOrg }, (db) => listOrders(db, co.aOrg, f, 5));
    if (first.next_cursor) {
      await expectSelfFiltered("listOrders page 2", (db, org) => listOrders(db, org, f, 5, first.next_cursor!));
    }
  });

  it.each(GROUP_BY)("get_sales_summary by %s", async (groupBy) => {
    await expectSelfFiltered("salesSummary", (db, org) => salesSummary(db, org, groupBy, {}, 36));
  });

  it("create_order (rolled back)", async () => {
    await expectSelfFiltered("createOrder", (db, org) =>
      createOrder(db, org, { customer: "info@datadarbar.example", orderDate: "2026-06-01", lines: [{ product: "Oak Office Desk", quantity: 1 }] }),
    );
  });
});
