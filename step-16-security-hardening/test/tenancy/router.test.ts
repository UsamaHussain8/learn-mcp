/// <reference types="vite/client" />
import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { readRoute, SHARED_ROUTE } from "../../src/db/router";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { parseClaims, resolveTenant } from "../../src/tenant/tenant";
import { callConfirmed, callTool } from "../mcp";
import { ORIGIN, type SignedIn, signUpAndConnect } from "../oauth";

// The tenant router (src/db/router.ts, behind forTenant). Two companies:
// "shared" lives in the shared tables, "dedicated" in its own database
// (HYPERDRIVE_DEDICATED_1). Both call the very same tools; only the tenants
// table says where each one's data is.

const D_MARK = "Zz-D ";

let shared: SignedIn;
let dedicated: SignedIn;
let sharedOrg: string;
let dedicatedOrg: string;

// Owner helpers: act for one company on one database, as the scripts do.
function onShared<T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]): Promise<T> {
  return withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, work);
}
function onDedicated<T>(orgId: string, work: Parameters<typeof withTenant<T>>[2]): Promise<T> {
  return withTenant(env.TEST_OWNER_DEDICATED_DATABASE_URL, { orgId }, work);
}
async function orderCount(on: typeof onShared, orgId: string): Promise<number> {
  return on(orgId, async (db) => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM orders WHERE org_id = $1", [orgId])).rows[0]!.n);
}
async function setDedicated(orgId: string, binding: string): Promise<void> {
  await onShared(orgId, (db) =>
    db.query(
      `INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', $2)
       ON CONFLICT (org_id) DO UPDATE SET tier = 'dedicated', database_binding = EXCLUDED.database_binding`,
      [orgId, binding],
    ),
  );
}

beforeAll(async () => {
  shared = await signUpAndConnect("Small distributor");
  dedicated = await signUpAndConnect("Large retailer");
  sharedOrg = shared.claims.org_id as string;
  dedicatedOrg = dedicated.claims.org_id as string;

  // What scripts/set-tier.ts and scripts/seed-company.ts do.
  await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, sharedOrg));
  await setDedicated(dedicatedOrg, "HYPERDRIVE_DEDICATED_1");
  await withDb(env.TEST_OWNER_DEDICATED_DATABASE_URL, (db) => copyDemoCompany(db, dedicatedOrg));
  // Mark the dedicated company's customers, so they are easy to spot anywhere.
  await onDedicated(dedicatedOrg, (db) => db.query("UPDATE customers SET name = $2 || name WHERE org_id = $1", [dedicatedOrg, D_MARK]));
});

describe("the tenant context", () => {
  it("carries each company's tier and database, read from the tenants table", async () => {
    const s = await resolveTenant(env.DB, parseClaims(shared.claims)!, "r1");
    const d = await resolveTenant(env.DB, parseClaims(dedicated.claims)!, "r2");
    expect(s).toMatchObject({ orgId: sharedOrg, tier: "shared", database: "HYPERDRIVE" });
    expect(d).toMatchObject({ orgId: dedicatedOrg, tier: "dedicated", database: "HYPERDRIVE_DEDICATED_1" });
  });

  it("puts a company with no tenants row on the shared tier", async () => {
    const route = await onShared("org_without_row", (db) => readRoute(db, "org_without_row"));
    expect(route).toEqual(SHARED_ROUTE);
  });
});

describe("the router", () => {
  it("serves a dedicated company from its own database, with the same tools", async () => {
    const reply = await callTool("get_sales_summary", { group_by: "customer", top: 36 }, 1, dedicated.accessToken);
    expect(reply.result.isError).toBeFalsy();
    const rows = reply.result.structuredContent?.rows as { group: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.group.startsWith(D_MARK))).toBe(true);
  });

  it("keeps the dedicated company's data out of the shared database", async () => {
    expect(await orderCount(onShared, dedicatedOrg)).toBe(0);
    expect(await orderCount(onDedicated, dedicatedOrg)).toBeGreaterThan(0);
    // And the shared company never sees the dedicated company's customers.
    const reply = await callTool("get_sales_summary", { group_by: "customer", top: 36 }, 1, shared.accessToken);
    expect(reply.result.isError).toBeFalsy();
    expect(JSON.stringify(reply.result)).not.toContain(D_MARK);
  });

  it("writes a dedicated company's order to its own database only", async () => {
    const customer = await onDedicated(dedicatedOrg, async (db) =>
      (await db.query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [dedicatedOrg])).rows[0]!.email,
    );
    const product = await onDedicated(dedicatedOrg, async (db) =>
      (await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [dedicatedOrg])).rows[0]!.name,
    );
    const before = { shared: await orderCount(onShared, dedicatedOrg), dedicated: await orderCount(onDedicated, dedicatedOrg) };

    const reply = await callConfirmed("create_order", { customer, lines: [{ product, quantity: 1 }] }, 1, dedicated.accessToken);
    expect(reply.result.isError, reply.result.content[0]?.text).toBeFalsy();

    expect(await orderCount(onShared, dedicatedOrg)).toBe(before.shared);
    expect(await orderCount(onDedicated, dedicatedOrg)).toBe(before.dedicated + 1);
  });

  it("refuses the request, and runs no tool, when a company's route names an unknown database", async () => {
    // A row the database allows (the name has the right shape) but this
    // Worker has no such binding. The router must not fall back to shared.
    const lost = await signUpAndConnect("Misrouted company");
    const orgId = lost.claims.org_id as string;
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, orgId));
    await setDedicated(orgId, "HYPERDRIVE_DEDICATED_9");

    const response = await SELF.fetch(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${lost.accessToken}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: {} } }),
    });
    expect(response.status).toBe(503);
    const body = (await response.json()) as { result?: unknown; error?: { message: string } };
    expect(body.result).toBeUndefined();
    expect(body.error?.message).toMatch(/can't be reached/);
  });
});

describe("the tenants table", () => {
  it("only accepts a binding name for a dedicated company, never a connection string", async () => {
    for (const [tier, binding] of [
      ["dedicated", null],
      ["dedicated", "HYPERDRIVE"],
      ["dedicated", "postgresql://stockroom_connector:secret@host/neondb"],
      ["shared", "HYPERDRIVE_DEDICATED_1"],
      ["enterprise", null],
    ] as const) {
      await expect(
        onShared("org_check_row", (db) => db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ('org_check_row', $1, $2)", [tier, binding])),
        `${tier} ${binding}`,
      ).rejects.toThrow();
    }
  });

  it("can't be changed by the Worker's connector role, even for its own company", async () => {
    await expect(
      withTenant(env.HYPERDRIVE.connectionString, { orgId: sharedOrg }, (db) =>
        db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [sharedOrg]),
      ),
    ).rejects.toThrow(/permission denied/);
  });

  it("shows the connector only the company it acts for", async () => {
    const rows = await withTenant(env.HYPERDRIVE.connectionString, { orgId: sharedOrg }, async (db) => (await db.query("SELECT org_id FROM tenants")).rows);
    expect(rows).toEqual([]);
  });
});

describe("every tenant database", () => {
  it("has the same migrations applied", async () => {
    const list = (url: string) => withDb(url, async (db) => (await db.query<{ name: string }>("SELECT name FROM schema_migrations ORDER BY name")).rows.map((r) => r.name));
    const sharedMigrations = await list(env.TEST_OWNER_DATABASE_URL);
    expect(sharedMigrations).toContain("0007_tenants.sql");
    expect(await list(env.TEST_OWNER_DEDICATED_DATABASE_URL)).toEqual(sharedMigrations);
  });
});

// The tools' and sales queries' source, as text, so a test can check what
// they refer to. Vite inlines these files at build time.
const toolSources = import.meta.glob<string>(["../../src/tools/*.ts", "../../src/sales/*.ts"], { query: "?raw", import: "default", eager: true });

describe("tool code", () => {
  it("never knows which tier or database it is using", () => {
    const files = Object.entries(toolSources);
    expect(files.length).toBeGreaterThan(5);
    for (const [file, source] of files) {
      // Tools reach Postgres only through forTenant; the tier, the router,
      // the bindings and connection strings are none of their business.
      expect(source, file).not.toMatch(/\btier\b|HYPERDRIVE|connectionString|db\/router|db\/bindings|\.database\b/);
    }
  });
});
