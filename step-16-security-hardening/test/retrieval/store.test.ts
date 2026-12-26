import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { TEST_EMBEDDER, testEmbedder } from "../../src/retrieval/embed";
import { splitPolicy } from "../../src/retrieval/split";
import { embedProductDescriptions, replacePolicyDocument } from "../../src/retrieval/store";
import { POLICY_SETS } from "./policy-files";

// Loading passages through the same role and policies the Worker uses:
// stockroom_connector, in a transaction acting for one company, under forced
// row-level security (db/migrations/0009). Company A is on the shared
// database, company B on the dedicated one, as in step 7.

const SHARED = () => env.HYPERDRIVE.connectionString;
const DEDICATED = () => env.HYPERDRIVE_DEDICATED_1.connectionString;

function newOrg(): string {
  return `org${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

async function load(url: string, orgId: string, set: keyof typeof POLICY_SETS) {
  const docs = Object.entries(POLICY_SETS[set]).map(([file, text]) => splitPolicy(file, text));
  return withTenant(url, { orgId }, async (db) => {
    const loaded = [];
    for (const doc of docs) loaded.push(await replacePolicyDocument(db, orgId, doc, testEmbedder, "test"));
    return loaded;
  });
}

const passagesOf = (url: string, orgId: string) =>
  withTenant(url, { orgId }, async (db) =>
    (await db.query<{ org_id: string; document_id: string; line: number; content: string; embedding_model: string; dims: number }>(
      "SELECT org_id, document_id, line, content, embedding_model, vector_dims(embedding) AS dims FROM policy_passages ORDER BY document_id, line",
    )).rows,
  );

describe("loading policy passages", () => {
  it("stores one passage per rule with its line, model and 1,024 numbers", async () => {
    const org = newOrg();
    const loaded = await load(SHARED(), org, "a");
    expect(loaded.map((d) => [d.documentId, d.passages])).toEqual([["credit-terms", 5], ["discounts", 5], ["returns", 5]]);

    const rows = await passagesOf(SHARED(), org);
    expect(rows).toHaveLength(15);
    expect(rows.every((r) => r.org_id === org && r.embedding_model === TEST_EMBEDDER && r.dims === 1024)).toBe(true);
    expect(rows.find((r) => r.document_id === "discounts" && r.line === 4)?.content).toMatch(/up to 20% off/);
  });

  it("replaces a document instead of adding a second copy", async () => {
    const org = newOrg();
    await load(SHARED(), org, "a");
    await load(SHARED(), org, "a");
    expect(await passagesOf(SHARED(), org)).toHaveLength(15);
  });

  it("keeps each company's passages to itself, on both tiers", async () => {
    const a = newOrg();
    const b = newOrg();
    const c = newOrg();
    await load(SHARED(), a, "a");
    await load(DEDICATED(), b, "b");
    await load(SHARED(), c, "b");

    // Every query below has no WHERE on org_id: row-level security alone decides.
    expect((await passagesOf(SHARED(), a)).every((r) => r.org_id === a)).toBe(true);
    expect((await passagesOf(SHARED(), c)).every((r) => r.org_id === c)).toBe(true);
    expect(await passagesOf(SHARED(), b)).toEqual([]); // B's passages are not in the shared database at all
    expect(await passagesOf(DEDICATED(), a)).toEqual([]);
    expect((await passagesOf(DEDICATED(), b)).map((r) => r.content).join(" ")).toContain("Indigo");
  });

  it("refuses to write a passage for another company", async () => {
    const a = newOrg();
    const b = newOrg();
    await load(SHARED(), a, "a");
    const doc = splitPolicy("discounts.md", POLICY_SETS.b["discounts.md"]);
    // Acting for B but naming A as the owner of the rows: WITH CHECK refuses it.
    await expect(withTenant(SHARED(), { orgId: b }, (db) => replacePolicyDocument(db, a, doc, testEmbedder, "test"))).rejects.toThrow(
      /row-level security/,
    );
    expect((await passagesOf(SHARED(), a)).find((r) => r.document_id === "discounts" && r.line === 4)?.content).toMatch(/20%/);
  });
});

describe("embedding product descriptions", () => {
  it("embeds every described product of the company and nobody else's", async () => {
    const org = `org${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
    await withDb(env.TEST_OWNER_DATABASE_URL, (db) => copyDemoCompany(db, org));

    const count = await withTenant(SHARED(), { orgId: org }, (db) => embedProductDescriptions(db, org, testEmbedder));
    expect(count).toBe(14);

    const rows = await withTenant(SHARED(), { orgId: org }, async (db) =>
      (await db.query<{ n: number; embedded: number }>(
        "SELECT count(*)::int AS n, count(*) FILTER (WHERE description_embedding_model = $1 AND vector_dims(description_embedding) = 1024)::int AS embedded FROM products",
        [TEST_EMBEDDER],
      )).rows[0],
    );
    expect(rows).toEqual({ n: 14, embedded: 14 });

    // The demo company's own products were not touched.
    const demo = await withTenant(SHARED(), { orgId: "org_demo" }, async (db) =>
      (await db.query<{ n: number }>("SELECT count(description_embedding)::int AS n FROM products")).rows[0]!.n,
    );
    expect(demo).toBe(0);
  });
});
