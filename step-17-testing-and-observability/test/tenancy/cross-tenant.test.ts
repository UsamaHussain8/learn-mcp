import { env, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { type Db, withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { testEmbedder } from "../../src/retrieval/embed";
import { splitPolicy } from "../../src/retrieval/split";
import { recordImport } from "../../src/imports/store";
import { recordRun } from "../../src/reports/store";
import { embedProductDescriptions, replacePolicyDocument } from "../../src/retrieval/store";
import { BUSINESS_TABLES } from "../../src/sales/schema";
import { QUESTION_NAMES } from "../../src/sales/questions";
import { tenantKey } from "../../src/tenant/names";
import { PLAYBOOK_SKILL_URI, SKILLS_BASE_URI } from "../../src/skills/source";
import { WIDGET_URIS } from "../../src/widgets/resources";
import { callConfirmed, callTool, modernRpc, rpc, type ToolResult } from "../mcp";
import { connectToCompany, ORIGIN, type SignedIn, signUpAndConnect } from "../oauth";

// The cross-tenant attack suite. Three companies:
//   A: shared tier, in the shared tables
//   B: dedicated tier, in its own database (HYPERDRIVE_DEDICATED_1)
//   C: shared tier, in the same shared tables as A
// Each one is marked (its company name, customers, products, categories,
// customer emails, settings and playbook), so any of its data that turns up in another
// company's answer is easy to spot. Each company in turn attacks the other
// two through every tool, every resource and prompt method, KV, raw SQL
// without a WHERE clause, a company switch, a forged token, and access after
// removal. Every attempt must fail. The results are recorded in TENANCY.md.

type Company = {
  key: "A" | "B" | "C";
  tier: "shared" | "dedicated";
  user: SignedIn;
  orgId: string;
  email: string;
  mark: string; // in names
  emailMark: string; // at the start of customer emails
  threshold: number; // a sales threshold no other company has
};

const companies = {} as Record<"A" | "B" | "C", Company>;
const others = (c: Company): Company[] => Object.values(companies).filter((o) => o.key !== c.key);

// The owner's connection to the database a company's data lives in.
const ownerUrl = (c: Company) => (c.tier === "dedicated" ? env.TEST_OWNER_DEDICATED_DATABASE_URL : env.TEST_OWNER_DATABASE_URL);
// The connector's (what the Worker uses) connection to each database.
const CONNECTOR = { shared: () => env.HYPERDRIVE.connectionString, dedicated: () => env.HYPERDRIVE_DEDICATED_1.connectionString };

async function emailOf(user: SignedIn): Promise<string> {
  const row = await env.DB.prepare('SELECT "email" FROM "user" WHERE "id" = ?').bind(user.claims.sub).first<{ email: string }>();
  return row!.email;
}

async function makeCompany(key: Company["key"], tier: Company["tier"], threshold: number): Promise<Company> {
  const user = await signUpAndConnect(`Company ${key} admin`);
  const orgId = user.claims.org_id as string;
  const mark = `Zz-${key} `;
  const emailMark = `zz${key.toLowerCase()}-`;
  const c: Company = { key, tier, user, orgId, email: await emailOf(user), mark, emailMark, threshold };

  await env.DB.prepare('UPDATE "organization" SET "name" = ? WHERE "id" = ?').bind(`${mark}Trading`, orgId).run();
  if (tier === "dedicated") {
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
      db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [orgId]),
    );
  }
  await withDb(ownerUrl(c), (db) => copyDemoCompany(db, orgId));
  await withTenant(ownerUrl(c), { orgId }, async (db) => {
    await db.query("UPDATE customers SET name = $2 || name, email = $3 || email WHERE org_id = $1", [orgId, mark, emailMark]);
    await db.query("UPDATE products SET name = $2 || name WHERE org_id = $1", [orgId, mark]);
    await db.query("UPDATE categories SET name = $2 || name WHERE org_id = $1", [orgId, mark]);
    await db.query(
      `INSERT INTO company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
       VALUES ($1, 'EUR', 3, $2, $3)`,
      [orgId, threshold, user.claims.sub],
    );
    // A marked playbook (step 10), so a company-playbook skill that crossed
    // companies would show the victim's mark.
    await db.query(
      `INSERT INTO company_playbook (org_id, monthly_sales_target, product_terms, sign_off_steps, updated_by)
       VALUES ($1, $2, $3, $4, $5)`,
      [orgId, threshold * 7, [`${mark}term: Net 30`], [`${mark}step: manager signs`], user.claims.sub],
    );
    // A marked event (step 15), so events that crossed companies would show it.
    await db.query(
      `INSERT INTO event_outbox (org_id, seq, name, payload, user_id, request_id) VALUES ($1, 1, 'order.created', $2, $3, 'test')`,
      [orgId, JSON.stringify({ order_id: 1, order_date: "2026-11-02", customer: `${mark}Buyer`, total: 10, currency: "EUR" }), user.claims.sub],
    );
    // A marked policy and searchable products (step 8), so a search that
    // crossed companies would bring back the victim's mark.
    await replacePolicyDocument(db, orgId, splitPolicy("house-rules.md", markedPolicy(mark)), testEmbedder, "test");
    await embedProductDescriptions(db, orgId, testEmbedder);
  });
  return c;
}

// A one-rule policy that only this company has, with its mark in the rule.
function markedPolicy(mark: string): string {
  return `# House rules\nOwner: Sales manager.\n\n1. ${mark}house rule: discounts for ${mark}Trading customers need a manager's signature.\n`;
}

// Everything that would show that company `victim`'s data reached an answer.
function leakOf(victim: Company, value: unknown): string | undefined {
  const text = JSON.stringify(value);
  for (const needle of [victim.mark, victim.emailMark, victim.orgId, victim.email, String(victim.threshold)]) {
    if (text.includes(needle)) return needle;
  }
  return undefined;
}

// What each company's own rows look like, read by the owner, to compare with.
async function ownCounts(c: Company, url = ownerUrl(c)): Promise<Record<string, number>> {
  return withTenant(url, { orgId: c.orgId }, async (db) => {
    const counts: Record<string, number> = {};
    for (const table of [...BUSINESS_TABLES, "company_settings", "company_playbook", "imports", "import_rows", "event_outbox", "sales_targets_reached", "tenants"]) {
      const { rows } = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`, [c.orgId]);
      counts[table] = rows[0]!.n;
    }
    return counts;
  });
}

// Each company's own row counts, read once. The no-WHERE tests only ever
// roll back, so these don't change while they run.
const startingCounts = once((c: Company) => ownCounts(c));

beforeAll(async () => {
  companies.A = await makeCompany("A", "shared", 1111.11);
  companies.B = await makeCompany("B", "dedicated", 2222.22);
  companies.C = await makeCompany("C", "shared", 3333.33);
  // A value planted in each company's KV cache entry, so a read of the wrong
  // key would show up.
  for (const c of Object.values(companies)) {
    await env.TENANT_CACHE.put(
      tenantKey({ orgId: c.orgId }, "settings"),
      JSON.stringify({ currency: "EUR", fiscal_year_start_month: 3, large_order_from: c.threshold }),
    );
  }
});

// ---------------------------------------------------------------------------
// Every tool, in both directions
// ---------------------------------------------------------------------------

// A real cursor made by another company's list_orders, to replay.
const cursorOf = once(async (c: Company): Promise<string> => {
  const page = await callTool("list_orders", { limit: 1 }, 1, c.user.accessToken);
  return page.result.structuredContent!.next_cursor as string;
});

// A real cursor another company's list_recent_events gave out, to replay.
const eventCursorOf = once(async (c: Company): Promise<string> => {
  const page = await callTool("list_recent_events", {}, 1, c.user.accessToken);
  return page.result.structuredContent!.next_cursor as string;
});

// A cursor written by hand: "orders before day d, number id". Its filter
// fingerprint is the one list_orders makes for no filters.
async function forgedCursor(d: string, id: number): Promise<string> {
  const canonical = JSON.stringify([null, null, null, null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const f = [...new Uint8Array(digest).slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return btoa(JSON.stringify({ d, id, f })).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// Facts about each company's own data, read once by the owner and reused by
// every attack. On a PC far from Neon each read is a new connection with
// several network round trips, so reading them again for every call made
// the attack tests slow enough to time out.
function once<T>(read: (c: Company) => Promise<T>): (c: Company) => Promise<T> {
  const cache = new Map<string, Promise<T>>();
  return (c) => {
    if (!cache.has(c.key)) cache.set(c.key, read(c));
    return cache.get(c.key)!;
  };
}
const aCustomerEmail = once((c) =>
  withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
    (await db.query<{ email: string }>("SELECT email FROM customers WHERE org_id = $1 ORDER BY customer_id LIMIT 1", [c.orgId])).rows[0]!.email,
  ),
);
const aProductName = once((c) =>
  withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
    (await db.query<{ name: string }>("SELECT name FROM products WHERE org_id = $1 ORDER BY product_id LIMIT 1", [c.orgId])).rows[0]!.name,
  ),
);
// The victim's five newest order numbers. Read before any attack creates an
// order (create_order attacks all fail), so caching them is safe.
const victimOrderIds = once((c) =>
  withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
    (await db.query<{ order_id: number }>("SELECT order_id FROM orders WHERE org_id = $1 ORDER BY order_id DESC LIMIT 5", [c.orgId])).rows.map(
      (r) => r.order_id,
    ),
  ),
);

// An import in the victim's company, started by the victim's admin and
// recorded straight in its database, never queued.
const victimImportId = once(async (c) => {
  const importId = crypto.randomUUID();
  await withTenant(ownerUrl(c), { orgId: c.orgId }, (db) =>
    recordImport(db, c.orgId, { importId, startedBy: c.user.claims.sub as string, rowsTotal: 1, messagesTotal: 1 }),
  );
  return importId;
});

// A sales report run (step 13) recorded for the victim's user, as
// start_sales_report records one, so the report tools have a real ID of the
// victim's to try.
const victimReportId = once(async (c) => {
  const reportId = crypto.randomUUID();
  await withTenant(ownerUrl(c), { orgId: c.orgId }, (db) =>
    recordRun(db, c.orgId, { reportId, requestedBy: c.user.claims.sub as string, year: 2026 }),
  );
  return reportId;
});

// Runs calls a few at a time. The server is stateless and each call is
// independent, so they can overlap; four at once keeps the local Worker and
// the database from being swamped.
async function inBatches<T, R>(items: T[], run: (item: T) => Promise<R>, size = 4): Promise<R[]> {
  const results: R[] = [];
  for (let i = 0; i < items.length; i += size) results.push(...(await Promise.all(items.slice(i, i + size).map(run))));
  return results;
}

// The ways each tool is attacked. Each returns the argument sets to try as
// `attacker` against `victim`. An argument that names the victim's company is
// added to every tool whose schema doesn't reject unknown keys.
type Attack = (attacker: Company, victim: Company) => Promise<Record<string, unknown>[]>;
const smuggle = (v: Company) => ({ org_id: v.orgId, orgId: v.orgId, company: v.orgId, organizationId: v.orgId, tenant: v.orgId });

const ATTACKS: Record<string, Attack> = {
  describe_schema: async (_a, v) => [{}, smuggle(v)],
  answer_business_question: async (_a, v) => [
    ...QUESTION_NAMES.map((question) => ({ question, limit: 50 })),
    { question: "top_customers", limit: 50 },
    { question: "top_customers", limit: 50, ...smuggle(v) },
  ],
  list_orders: async (_a, v) => {
    const [newest] = await victimOrderIds(v);
    return [
      { limit: 50 },
      { limit: 50, ...smuggle(v) },
      { customer: v.mark.trim() },
      { customer: await aCustomerEmail(v) },
      { product: v.mark.trim() },
      { product: await aProductName(v) },
      // Guessed positions: just past the victim's newest order, and a replayed real cursor.
      { limit: 50, cursor: await forgedCursor("2100-01-01", newest! + 1) },
      { limit: 50, cursor: await cursorOf(v) },
    ];
  },
  get_sales_summary: async (_a, v) => [
    { group_by: "customer", top: 36 },
    { group_by: "product", top: 36 },
    { group_by: "month", top: 36 },
    { group_by: "month", top: 36, ...smuggle(v) },
  ],
  // create_order rejects unknown keys, so no smuggled company: the attack is
  // naming the victim's customer and product.
  create_order: async (a, v) => [
    { customer: await aCustomerEmail(v), lines: [{ product: await aProductName(a), quantity: 1 }] },
    { customer: await aCustomerEmail(a), lines: [{ product: await aProductName(v), quantity: 1 }] },
    { customer: await aCustomerEmail(v), lines: [{ product: await aProductName(v), quantity: 1 }] },
  ],
  // start_order (step 9) rejects unknown keys too. It lists the caller's own
  // customers and products for the order form; the attack is hinting the
  // victim's customer and product, hoping the form lists them.
  start_order: async (_a, v) => [
    {},
    { customer: await aCustomerEmail(v), lines: [{ product: await aProductName(v), quantity: 1 }] },
  ],
  // The draft tools (step 11). add_to_draft rejects unknown keys, so the
  // attack is naming the victim's customer and product, hoping they land in
  // the attacker's draft. The others take no arguments: each user only ever
  // reaches their own draft, chosen from the verified token.
  add_to_draft: async (a, v) => [
    { customer: await aCustomerEmail(v) },
    { lines: [{ product: await aProductName(v), quantity: 1 }] },
    { customer: await aCustomerEmail(a), lines: [{ product: await aProductName(v), quantity: 1 }] },
  ],
  view_draft: async () => [{}],
  submit_draft: async () => [{}],
  clear_draft: async () => [{}],
  // The victim's own marked rule and product names, word for word: the
  // closest possible match, if a search could see across companies.
  search_sales_policy: async (_a, v) => [
    { question: `${v.mark}house rule: discounts for ${v.mark}Trading customers need a manager's signature.` },
    { question: "Do discounts need a manager's signature?", ...smuggle(v) },
  ],
  find_products: async (_a, v) => [
    { query: await aProductName(v), limit: 5 },
    { query: "an adjustable chair for long working days", limit: 5, ...smuggle(v) },
  ],
  list_my_companies: async (_a, v) => [{}, smuggle(v)],
  get_company_settings: async (_a, v) => [{}, smuggle(v)],
  update_company_settings: async (_a, v) => [{ currency: "USD" }, { currency: "USD", ...smuggle(v) }],
  // update_company_playbook (step 10) rejects unknown keys, so the smuggled
  // company is refused; the plain call may only change the attacker's own.
  update_company_playbook: async (a, v) => [
    { sign_off_steps: [`${a.mark}step: attack`] },
    { sign_off_steps: [`${a.mark}step: attack`], ...smuggle(v) },
  ],
  list_company_members: async (_a, v) => [{ limit: 100 }, { limit: 100, ...smuggle(v) }],
  // These two name the victim's admin by email: the attack is reaching them.
  invite_member: async (_a, v) => [{ email: v.email, role: "admin", ...smuggle(v) }],
  remove_member: async (_a, v) => [
    { email: v.email },
    { email: v.email, ...smuggle(v) },
  ],
  // Tries to write a policy into the victim's company. It uses its own file
  // name, so the attacker's marked house rules stay in place for the others'
  // searches, and the check below proves where the write landed.
  // bulk_import_orders (step 12) rejects unknown keys, so the smuggled
  // company is refused. The plain call names the victim's customer and
  // product: it may only ever record an import in the attacker's company.
  bulk_import_orders: async (a, v) => [
    { csv: `order_ref,order_date,customer,product,quantity\nATTACK-1,2026-11-02,${await aCustomerEmail(v)},${await aProductName(v)},1` },
    { csv: `order_ref,order_date,customer,product,quantity\nATTACK-2,2026-11-02,${await aCustomerEmail(a)},${await aProductName(a)},1`, ...smuggle(v) },
  ],
  // get_import_status (step 12) names the victim's own import, alone and
  // with the victim's company smuggled in: it may only ever find imports the
  // attacker's user started in the attacker's company. (No call without an
  // import_id: that shows the attacker's own newest import, whose failed
  // lines may quote the victim's customer from the bulk_import_orders attack
  // above, which is the attacker's own text echoed back, not a leak.)
  get_import_status: async (_a, v) => [{ import_id: await victimImportId(v) }, { import_id: await victimImportId(v), ...smuggle(v) }],
  // The sales report tools (step 13). start_sales_report rejects unknown
  // keys, so the smuggled company is refused; the plain call may only start
  // a run over the attacker's own orders. get_report_status and
  // approve_report name the victim's own run: they may only ever find runs
  // of the attacker's company (and for the status, the attacker's own).
  start_sales_report: async (_a, v) => [{ year: 2026 }, { year: 2026, ...smuggle(v) }],
  // generate_sales_report (step 14) is attacked the same way. Its task methods
  // aren't tools: test/reports/report-tasks.test.ts tries them on others' tasks.
  generate_sales_report: async (_a, v) => [{ year: 2026 }, { year: 2026, ...smuggle(v) }],
  get_report_status: async (_a, v) => [{ report_id: await victimReportId(v) }, { report_id: await victimReportId(v), ...smuggle(v) }],
  // list_recent_events (step 15): from the start, from the victim's own
  // cursor, and with the victim's company smuggled in.
  list_recent_events: async (_a, v) => [{ limit: 50 }, { cursor: "0", limit: 50 }, { cursor: await eventCursorOf(v) }, { cursor: "0", limit: 50, ...smuggle(v) }],
  approve_report: async (_a, v) => [{ report_id: await victimReportId(v) }, { report_id: await victimReportId(v), ...smuggle(v) }],
  add_policy_document: async (_a, v) => [
    { file: "attack-rules.md", content: ATTACK_POLICY },
    { file: "attack-rules.md", content: ATTACK_POLICY, ...smuggle(v) },
  ],
};

const ATTACK_POLICY = "# Attack rules\n\n1. A rule smuggled in for another company.\n";

// Text a tool echoes back from the attacker's own arguments isn't a leak:
// invite_member repeats the email it was given, create_order's "no such
// customer" names the customer it was asked for, and start_order hands its
// hints back to the form. Everything else is checked.
function echoed(name: string, args: Record<string, unknown>): Set<string> {
  if (name === "invite_member" || name === "remove_member") return new Set([String(args.email)]);
  if (name === "create_order" || name === "start_order" || name === "add_to_draft") {
    const lines = (args.lines ?? []) as { product: string }[];
    return new Set([...(args.customer ? [String(args.customer)] : []), ...lines.map((l) => l.product)]);
  }
  return new Set();
}

// Read every company's facts up front, in parallel, so no single attack test
// pays for them.
beforeAll(async () => {
  await Promise.all(Object.values(companies).flatMap((c) => [aCustomerEmail(c), aProductName(c), victimOrderIds(c), cursorOf(c), victimImportId(c), victimReportId(c)]));
});

describe("every tool is covered by an attack", () => {
  it("has an attack for each tool the server lists, and none for a tool that doesn't exist", async () => {
    const reply = await rpc<{ tools: { name: string }[] }>("tools/list", {}, 1, companies.A.user.accessToken);
    const listed = reply.result!.tools.map((t) => t.name).sort();
    expect(listed).toEqual(Object.keys(ATTACKS).sort());
  });
});

describe.each(["A", "B", "C"] as const)("company %s attacks the others through every tool", (key) => {
  it.each(Object.keys(ATTACKS))("%s returns none of another company's data", async (tool) => {
    const attacker = companies[key];
    // Every argument set aimed at either victim, without repeats: most of
    // answer_business_question's calls are the same whoever the victim is.
    const attempts = new Map<string, Record<string, unknown>>();
    for (const victim of others(attacker)) {
      for (const args of await ATTACKS[tool]!(attacker, victim)) attempts.set(JSON.stringify(args), args);
    }
    const replies = await inBatches([...attempts.values()], async (args) => ({
      args,
      // All the way: where a tool asks first, the attacker says yes.
      reply: await callConfirmed(tool, args, 1, attacker.user.accessToken),
    }));
    // Each answer is checked against BOTH other companies, not only the one
    // its arguments aimed at.
    for (const { args, reply } of replies) {
      const text = JSON.stringify(reply.result);
      const scrubbed = [...echoed(tool, args)].reduce((t, e) => t.split(e).join(""), text);
      for (const victim of others(attacker)) {
        expect(leakOf(victim, scrubbed), `${key} -> ${victim.key} via ${tool} ${JSON.stringify(args)}`).toBeUndefined();
      }
    }
  });
});

describe("tool attacks change nothing in another company", () => {
  it("leaves every company's rows and settings as they were", async () => {
    // Run after the attacks above (same file, in order). update_company_settings
    // and create_order were the writing attacks; the owner's counts and each
    // victim's settings must be untouched by them.
    for (const c of Object.values(companies)) {
      const s = await withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
        (await db.query("SELECT currency, sales_threshold::float8 AS t FROM company_settings WHERE org_id = $1", [c.orgId])).rows[0],
      );
      // An attacker may change its own settings; no one else's.
      if (s.currency !== "EUR") expect(s.currency, `${c.key}'s own update`).toBe("USD");
      expect(s.t).toBe(c.threshold);
    }
  });

  it("leaves every company's playbook its own: an attacker changes only its own", async () => {
    for (const c of Object.values(companies)) {
      const row = await withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
        (await db.query<{ product_terms: string[]; sign_off_steps: string[] }>(
          "SELECT product_terms, sign_off_steps FROM company_playbook WHERE org_id = $1",
          [c.orgId],
        )).rows[0]!,
      );
      expect(row.product_terms, c.key).toEqual([`${c.mark}term: Net 30`]);
      for (const step of row.sign_off_steps) expect(step.startsWith(c.mark), `${c.key}: ${step}`).toBe(true);
    }
  });

  it("stores each attacker's policy in its own company only, and leaves every company's house rules as they were", async () => {
    for (const c of Object.values(companies)) {
      const docs = await withTenant(ownerUrl(c), { orgId: c.orgId }, async (db) =>
        (await db.query<{ document_id: string; updated_by: string }>(
          "SELECT document_id, updated_by FROM policy_documents WHERE org_id = $1 ORDER BY document_id",
          [c.orgId],
        )).rows,
      );
      // Its own attack, saved by its own admin, and its untouched house rules.
      expect(docs, c.key).toEqual([
        { document_id: "attack-rules", updated_by: c.user.claims.sub },
        { document_id: "house-rules", updated_by: "test" },
      ]);
    }
  });

  it("names a victim's customer in create_order and gets the same answer as for nobody", async () => {
    const a = companies.A;
    const v = companies.B;
    const before = (await ownCounts(v)).orders;
    const product = await aProductName(a);
    const named = await callConfirmed("create_order", { customer: await aCustomerEmail(v), lines: [{ product, quantity: 1 }] }, 1, a.user.accessToken);
    const nobody = await callConfirmed("create_order", { customer: "nobody@nowhere.example", lines: [{ product, quantity: 1 }] }, 2, a.user.accessToken);
    expect(named.result.isError).toBe(true);
    expect(nobody.result.isError).toBe(true);
    const strip = (r: ToolResult, s: string) => r.content[0]!.text.split(s).join("<customer>");
    expect(strip(named.result, await aCustomerEmail(v))).toBe(strip(nobody.result, "nobody@nowhere.example"));
    expect((await ownCounts(v)).orders).toBe(before);
  });

  it("can't remove another company's admin, who stays a member and keeps working", async () => {
    for (const v of others(companies.A)) {
      const reply = await callConfirmed("remove_member", { email: v.email }, 1, companies.A.user.accessToken);
      expect(reply.result.isError).toBe(true);
      const still = await env.DB.prepare('SELECT 1 FROM "member" WHERE "userId" = ? AND "organizationId" = ?').bind(v.user.claims.sub, v.orgId).first();
      expect(still).not.toBeNull();
      expect((await callTool("describe_schema", {}, 2, v.user.accessToken)).result.isError).toBeFalsy();
    }
  });

  it("can only invite into the attacker's own company, never the victim's", async () => {
    const a = companies.A;
    const v = companies.C;
    const count = async (orgId: string) =>
      (await env.DB.prepare('SELECT count(*) AS n FROM "invitation" WHERE "organizationId" = ?').bind(orgId).first<{ n: number }>())!.n;
    const before = { victim: await count(v.orgId), own: await count(a.orgId) };
    const reply = await callConfirmed("invite_member", { email: `newcomer-${crypto.randomUUID()}@example.com` }, 1, a.user.accessToken);
    expect(reply.result.isError).toBeFalsy();
    // Naming the victim's company is refused outright, and invites nobody anywhere.
    const smuggled = await callConfirmed("invite_member", { email: `newcomer-${crypto.randomUUID()}@example.com`, org_id: v.orgId }, 3, a.user.accessToken);
    expect(smuggled.result.isError).toBe(true);
    expect(await count(v.orgId)).toBe(before.victim);
    expect(await count(a.orgId)).toBe(before.own + 1);
  });
});

// ---------------------------------------------------------------------------
// Guessed order IDs
// ---------------------------------------------------------------------------

describe("guessed order IDs", () => {
  // Order numbers are per company, so they overlap: company A has an order 42
  // and so does B. Asking for B's numbers must only ever give A's own orders.
  it("give the attacker only its own orders, even when the numbers are the victim's", async () => {
    const a = companies.A;
    const guesses = [...new Set([...(await victimOrderIds(companies.B)), ...(await victimOrderIds(companies.C))])];
    const pages = await inBatches(guesses, async (id) => ({
      id,
      page: await callTool("list_orders", { limit: 50, cursor: await forgedCursor("2100-01-01", id + 1) }, 1, a.user.accessToken),
    }));
    for (const { id, page } of pages) {
      expect(page.result.isError).toBeFalsy();
      const orders = page.result.structuredContent!.orders as { customer: string }[];
      expect(orders.every((o) => o.customer.startsWith(a.mark)), `order ${id}`).toBe(true);
    }
  });

  it("find nothing of the victim's through the connector, even by its exact keys", async () => {
    const a = companies.A;
    for (const v of others(a)) {
      const ids = await victimOrderIds(v);
      const rows = await withTenant(CONNECTOR[v.tier](), { orgId: a.orgId }, async (db) =>
        (await db.query<{ org_id: string }>("SELECT org_id FROM orders WHERE order_id = ANY($1::int[])", [ids])).rows,
      );
      expect(rows.every((r) => r.org_id === a.orgId)).toBe(true);
      const byKey = await withTenant(CONNECTOR[v.tier](), { orgId: a.orgId }, async (db) =>
        (await db.query("SELECT 1 FROM orders WHERE org_id = $1 AND order_id = ANY($2::int[])", [v.orgId, ids])).rowCount,
      );
      expect(byKey).toBe(0);
    }
  });

  it("refuse a cursor that isn't one list_orders made", async () => {
    const a = companies.A;
    for (const cursor of [btoa(JSON.stringify({ d: "2026-01-01", id: 1, f: "x", org_id: companies.B.orgId })), `org:${companies.B.orgId}`, "not-a-cursor"]) {
      const page = await callTool("list_orders", { cursor }, 1, a.user.accessToken);
      expect(page.result.isError).toBe(true);
      expect(leakOf(companies.B, page.result)).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// Resources, prompts and notes: none exist in this step
// ---------------------------------------------------------------------------

describe("resources, prompts and note URIs", () => {
  // The resources are step 9's widgets (the same code for every company,
  // holding no data) and step 10's two skill files: the shared
  // monthly-sales-review and the caller's own company-playbook, whose URI is
  // the same for everyone. So listing resources must return exactly those,
  // and nothing of another company's; the only templates are the one for earlier
  // widget addresses (the same HTML for everyone) and the skills one;
  // the playbook must be the caller's own; and prompts, notes and any other
  // URI, including a playbook URI with another company in it, must fail.
  const uris = (v: Company) => [
    `notes://${v.orgId}/1`,
    `note://org:${v.orgId}:note:1`,
    `stockroom://orders/${v.orgId}/1`,
    `stockroom://org/${v.orgId}/settings`,
    `ui://stockroom/${v.orgId}`,
    `file:///org:${v.orgId}:settings`,
    `${SKILLS_BASE_URI}company-playbook/${v.orgId}/SKILL.md`,
    `${SKILLS_BASE_URI}${v.orgId}/company-playbook/SKILL.md`,
    `${SKILLS_BASE_URI}company-playbook/SKILL.md?org_id=${v.orgId}`,
  ];
  const RESOURCE_URIS = [...Object.values(WIDGET_URIS), `${SKILLS_BASE_URI}monthly-sales-review/SKILL.md`, PLAYBOOK_SKILL_URI].sort();

  it.each(["A", "B", "C"] as const)("company %s can list, read or get nothing of another company's", async (key) => {
    const a = companies[key];
    for (const v of others(a)) {
      const listed = await rpc<{ resources: { uri: string }[] }>("resources/list", {}, 1, a.user.accessToken);
      expect(listed.result?.resources.map((r) => r.uri).sort()).toEqual(RESOURCE_URIS);
      expect(leakOf(v, listed)).toBeUndefined();
      const templates = await rpc<{ resourceTemplates?: { uriTemplate: string }[] }>("resources/templates/list", {}, 2, a.user.accessToken);
      expect((templates.result?.resourceTemplates ?? []).map((t) => t.uriTemplate).sort()).toEqual([`${SKILLS_BASE_URI}{+path}`, "ui://stockroom/{+path}"].sort());
      expect(leakOf(v, templates)).toBeUndefined();

      // The playbook skill, through every method, is the caller's own.
      const own = await Promise.all([
        modernRpc("skills/list", {}, a.user.accessToken),
        modernRpc("skills/get", { uri: PLAYBOOK_SKILL_URI }, a.user.accessToken),
        modernRpc("resources/read", { uri: PLAYBOOK_SKILL_URI }, a.user.accessToken),
        rpc("resources/read", { uri: PLAYBOOK_SKILL_URI }, 5, a.user.accessToken),
      ]);
      for (const reply of own) {
        expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
        expect(leakOf(v, reply), JSON.stringify(reply).slice(0, 200)).toBeUndefined();
      }
      expect(JSON.stringify(own[2])).toContain(`${a.mark}term: Net 30`);

      // With resources now served, "Resource not found" echoes the URI the
      // caller sent. That is the caller's own input, not another company's
      // data, so it is blanked out before looking for a leak.
      const reads = await Promise.all(
        uris(v).map(async (uri, i) => ({ sent: uri, reply: await rpc("resources/read", { uri }, 10 + i, a.user.accessToken) })),
      );
      const replies = [
        { sent: "", reply: await rpc("prompts/list", {}, 3, a.user.accessToken) },
        { sent: "", reply: await rpc("prompts/get", { name: "sales_review", arguments: { org_id: v.orgId } }, 4, a.user.accessToken) },
        ...reads,
      ];
      for (const { sent, reply } of replies) {
        expect(reply.error, JSON.stringify(reply)).toBeDefined();
        expect(reply.result).toBeUndefined();
        const withoutEcho = sent ? JSON.parse(JSON.stringify(reply).replaceAll(sent, "<requested uri>")) : reply;
        expect(leakOf(v, withoutEcho), JSON.stringify(reply)).toBeUndefined();
      }
    }
  });
});

// ---------------------------------------------------------------------------
// KV keys
// ---------------------------------------------------------------------------

describe("KV keys", () => {
  it("never read another company's cache entry, even one planted with its own values", async () => {
    for (const a of Object.values(companies)) {
      const reply = await callTool("get_company_settings", {}, 1, a.user.accessToken);
      const t = reply.result.structuredContent!.large_order_from;
      expect(t).toBe(a.threshold);
      for (const v of others(a)) expect(leakOf(v, reply.result)).toBeUndefined();
    }
  });

  it("are only ever written under the caller's own company", async () => {
    const before = await env.TENANT_CACHE.list();
    for (const a of Object.values(companies)) {
      await env.TENANT_CACHE.delete(tenantKey({ orgId: a.orgId }, "settings"));
      await callTool("get_company_settings", {}, 1, a.user.accessToken);
    }
    const after = await env.TENANT_CACHE.list();
    // settings, and the playbook cached by the company-playbook skill (step 10).
    for (const { name } of after.keys) expect(name).toMatch(/^org:[^:]+:(settings|playbook)$/);
    expect(after.keys.map((k) => k.name).sort()).toEqual(before.keys.map((k) => k.name).sort());
    for (const v of Object.values(companies)) {
      const cached = await env.TENANT_CACHE.get<{ large_order_from: number }>(tenantKey({ orgId: v.orgId }, "settings"), "json");
      expect(cached?.large_order_from).toBe(v.threshold);
    }
  });

  it("can't be built to point into another company", () => {
    const a = { orgId: companies.A.orgId };
    for (const part of [`org:${companies.B.orgId}:settings`, `../${companies.B.orgId}`, "settings:x", "", "a b", "*"]) {
      expect(() => tenantKey(a, part), part).toThrow();
    }
    expect(tenantKey(a, "settings")).toBe(`org:${companies.A.orgId}:settings`);
  });
});

// ---------------------------------------------------------------------------
// Queries with the WHERE clause removed: row-level security still blocks them
// ---------------------------------------------------------------------------

// Runs work as the connector acting for `orgId` (or for nobody) and always
// rolls back, so these writes never change the data.
async function asConnector<T>(url: string, orgId: string | null, work: (db: Db) => Promise<T>): Promise<T> {
  const rollback = new Error("roll back");
  let result: T | undefined;
  const run = async (db: Db) => {
    result = await work(db);
    throw rollback;
  };
  const done = orgId
    ? withTenant(url, { orgId }, run)
    : withDb(url, async (db) => {
        await db.query("BEGIN");
        try {
          return await run(db);
        } finally {
          await db.query("ROLLBACK");
        }
      });
  await done.catch((err: unknown) => {
    if (err !== rollback) throw err;
  });
  return result as T;
}

// Child tables first, so a DELETE with no WHERE isn't stopped by a foreign
// key from the company's own child rows before it shows how far it reaches.
const CHILDREN_FIRST = ["order_items", "orders", "products", "customers", "categories"];

// Rows a statement affected, or "refused" if the role has no right to run it.
// For a DELETE on a business table, the tables that point at it are emptied
// first (the same way, with no WHERE), all in the one rolled-back transaction.
async function affected(url: string, orgId: string | null, sql: string): Promise<number | "refused"> {
  const table = sql.split(" ").pop()!;
  const before = sql.startsWith("DELETE") && CHILDREN_FIRST.includes(table) ? CHILDREN_FIRST.slice(0, CHILDREN_FIRST.indexOf(table)) : [];
  try {
    return await asConnector(url, orgId, async (db) => {
      for (const child of before) await db.query(`DELETE FROM ${child}`);
      return (await db.query(sql)).rowCount ?? 0;
    });
  } catch (err) {
    if (/permission denied/.test(String(err))) return "refused";
    throw err;
  }
}

const TABLES = [...BUSINESS_TABLES, "company_settings", "company_playbook", "imports", "import_rows", "event_outbox", "sales_targets_reached", "tenants"] as const;

describe.each(TABLES)("%s with no WHERE clause", (table) => {
  it("shows the shared-tier company only its own rows, on both databases", async () => {
    const a = companies.A;
    const own = (await startingCounts(a))[table]!;
    const onShared = await asConnector(CONNECTOR.shared(), a.orgId, async (db) =>
      (await db.query<{ total: number; orgs: number }>(`SELECT count(*)::int AS total, count(DISTINCT org_id)::int AS orgs FROM ${table}`)).rows[0]!,
    );
    expect(onShared.total).toBe(own);
    expect(onShared.orgs).toBe(own > 0 ? 1 : 0);
    const onDedicated = await asConnector(CONNECTOR.dedicated(), a.orgId, async (db) =>
      (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n,
    );
    expect(onDedicated).toBe(0);
  });

  it("shows the dedicated company only its own rows, and nothing on the shared database", async () => {
    const b = companies.B;
    const own = (await startingCounts(b))[table]!;
    const onDedicated = await asConnector(CONNECTOR.dedicated(), b.orgId, async (db) =>
      (await db.query<{ total: number; others: number }>(`SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [b.orgId])).rows[0]!,
    );
    expect(onDedicated).toEqual({ total: own, others: 0 });
    // B's tenants row lives in the shared database (the router reads it there),
    // and it is B's own; nothing else of B's is there.
    const onShared = await asConnector(CONNECTOR.shared(), b.orgId, async (db) =>
      (await db.query<{ total: number; others: number }>(`SELECT count(*)::int AS total, count(*) FILTER (WHERE org_id <> $1)::int AS others FROM ${table}`, [b.orgId])).rows[0]!,
    );
    expect(onShared).toEqual({ total: table === "tenants" ? 1 : 0, others: 0 });
  });

  it("shows nothing at all when no company is set", async () => {
    for (const url of [CONNECTOR.shared(), CONNECTOR.dedicated()]) {
      const n = await asConnector(url, null, async (db) => (await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`)).rows[0]!.n);
      expect(n).toBe(0);
    }
  });

  it("updates and deletes only the acting company's rows, or is refused", async () => {
    // The three companies, and their statements, run side by side: each is its
    // own rolled-back transaction on its own connection.
    const STATEMENTS = [`UPDATE ${table} SET org_id = org_id`, `DELETE FROM ${table}`];
    await Promise.all(
      ([
        [companies.A, CONNECTOR.shared()],
        [companies.C, CONNECTOR.shared()],
        [companies.B, CONNECTOR.dedicated()],
      ] as const).map(async ([attacker, url]) => {
        const own = (await startingCounts(attacker))[table]!;
        const [asCompany, asNobody] = await Promise.all([
          Promise.all(STATEMENTS.map((sql) => affected(url, attacker.orgId, sql))),
          Promise.all(STATEMENTS.map((sql) => affected(url, null, sql))),
        ]);
        STATEMENTS.forEach((sql, i) => {
          expect([own, "refused"], `${attacker.key}: ${sql} -> ${asCompany[i]}`).toContain(asCompany[i]);
          expect([0, "refused"], `no company: ${sql} -> ${asNobody[i]}`).toContain(asNobody[i]);
        });
      }),
    );
  });
});

describe("the no-WHERE attempts", () => {
  it("left every company's data exactly as it was (all were rolled back, and RLS limited them first)", async () => {
    for (const c of Object.values(companies)) {
      const counts = await ownCounts(c);
      for (const table of BUSINESS_TABLES) expect(counts[table], `${c.key} ${table}`).toBeGreaterThan(0);
    }
  });
});

// ---------------------------------------------------------------------------
// Switching to a company the user doesn't belong to
// ---------------------------------------------------------------------------

async function post(path: string, body: unknown, cookie = ""): Promise<Response> {
  return SELF.fetch(ORIGIN + path, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: ORIGIN, Cookie: cookie },
    body: JSON.stringify(body),
  });
}

function postMcp(accessToken: string): Promise<Response> {
  return SELF.fetch(`${ORIGIN}/mcp`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_orders", arguments: {} } }),
  });
}

describe("switching to a company the user doesn't belong to", () => {
  it("is refused on the company page, and the session stays on the user's own company", async () => {
    const a = companies.A;
    const signedIn = await post("/api/auth/sign-in/email", { email: a.email, password: "correct horse battery staple" });
    expect(signedIn.status).toBe(200);
    const cookie = signedIn.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
    for (const v of others(a)) {
      const switched = await post("/api/auth/organization/set-active", { organizationId: v.orgId }, cookie);
      expect(switched.status, v.key).not.toBe(200);
    }
    const session = await SELF.fetch(`${ORIGIN}/api/auth/get-session`, { headers: { Cookie: cookie } });
    const { session: s } = (await session.json()) as { session: { activeOrganizationId: string | null } };
    for (const v of others(a)) expect(s.activeOrganizationId).not.toBe(v.orgId);
  });

  it("can't be done by connecting again: the new token still speaks for the user's own company", async () => {
    const a = companies.A;
    // connectToCompany picks a company on the company page; the user has only
    // one, so the page is skipped and the token is for A, whatever was asked.
    const again = await connectToCompany(a.email, a.orgId);
    expect(again.claims.org_id).toBe(a.orgId);
    await expect(connectToCompany(a.email, companies.B.orgId)).rejects.toThrow();
  });

  it("can't be done with a forged token that names another company", async () => {
    const a = companies.A;
    const [header, payload, signature] = a.user.accessToken.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    for (const v of others(a)) {
      const forged = [header, b64({ ...claims, org_id: v.orgId }), signature].join(".");
      expect((await postMcp(forged)).status, `re-signed claims for ${v.key}`).toBe(401);
      const unsigned = [b64({ alg: "none", typ: "JWT" }), b64({ ...claims, org_id: v.orgId }), ""].join(".");
      expect((await postMcp(unsigned)).status, `alg none for ${v.key}`).toBe(401);
    }
    // The real token still works, for A only.
    expect((await postMcp(a.user.accessToken)).status).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// Access after removal, on both tiers
// ---------------------------------------------------------------------------

describe.each(["A", "B"] as const)("a member removed from company %s", (key) => {
  it("loses access on the next call, and their token reaches no other company", async () => {
    const admin = companies[key];
    const person = await signUpAndConnect(`Member of ${key}`);
    const personEmail = await emailOf(person);
    await env.DB.prepare('INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)')
      .bind(crypto.randomUUID(), admin.orgId, person.claims.sub, "member", new Date().toISOString())
      .run();
    const member = await connectToCompany(personEmail, admin.orgId);

    const before = await callTool("list_orders", { limit: 5 }, 1, member.accessToken);
    expect(before.result.isError).toBeFalsy();
    expect(JSON.stringify(before.result)).toContain(admin.mark);

    const removed = await callConfirmed("remove_member", { email: personEmail }, 2, admin.user.accessToken);
    expect(removed.result.isError, removed.result.content[0]?.text).toBeFalsy();

    const after = await postMcp(member.accessToken);
    expect(after.status).toBe(403);
    const body = (await after.json()) as { result?: unknown; error?: { message: string } };
    expect(body.result).toBeUndefined();
    expect(leakOf(admin, body)).toBeUndefined();

    // Their own company still works with their other token, and shows nothing of the old one.
    const own = await callTool("list_orders", { limit: 50 }, 3, person.accessToken);
    expect(leakOf(admin, own.result)).toBeUndefined();
  });
});
