import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { testEmbedder } from "../../src/retrieval/embed";
import { fuseByRank, searchProductsByWords, searchProductsHybrid, wordQuery } from "../../src/retrieval/search";
import { embedProductDescriptions, productText } from "../../src/retrieval/store";

// Search by words beside search by meaning, for product codes (db/migrations/0010,
// src/retrieval/search.ts). Run as stockroom_connector, under row-level security.

const OWNER = () => env.TEST_OWNER_DATABASE_URL;
const SHARED = () => env.HYPERDRIVE.connectionString;

function newOrg(): string {
  return `org${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;
}

describe("wordQuery", () => {
  it("keeps codes whole and joins the words with or", () => {
    expect(wordQuery("price of SG-620")).toBe("price or of or SG-620");
    expect(wordQuery("  FN-720?! ")).toBe("FN-720");
  });

  it("drops anything that isn't a word, so odd input can't change the query", () => {
    expect(wordQuery("'; DROP TABLE products; --")).toBe("DROP or TABLE or products");
    expect(wordQuery("!!! ---")).toBe("");
  });
});

describe("fuseByRank", () => {
  it("adds 1 / (60 + place) from every list, so an item both lists found comes first", () => {
    const fused = fuseByRank([["x", "both"], ["both", "y"]], (s) => s);
    expect(fused.map((f) => f.item)).toEqual(["both", "x", "y"]);
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61);
    expect(fused[1]!.score).toBeCloseTo(1 / 61);
  });

  it("returns nothing when no list found anything", () => {
    expect(fuseByRank<string>([[], []], (s) => s)).toEqual([]);
  });
});

describe("product codes and search", () => {
  const a = newOrg();
  const b = newOrg();

  beforeAll(async () => {
    for (const org of [a, b]) await withDb(OWNER(), (db) => copyDemoCompany(db, org));
    // B gets a code no other company has, to check A can't find it.
    await withTenant(OWNER(), { orgId: b }, (db) => db.query("UPDATE products SET sku = 'ZZ-999' WHERE org_id = $1 AND name = 'Visitor Chair'", [b]));
    for (const org of [a, b]) await withTenant(OWNER(), { orgId: org }, (db) => embedProductDescriptions(db, org, testEmbedder));
  });

  it("gives every copied sample product its code", async () => {
    const rows = await withTenant(SHARED(), { orgId: a }, async (db) =>
      (await db.query<{ name: string; sku: string }>("SELECT name, sku FROM products WHERE org_id = $1 ORDER BY sku", [a])).rows,
    );
    expect(rows).toHaveLength(14);
    expect(rows.every((r) => /^[A-Z]{2}-\d{3}$/.test(r.sku))).toBe(true);
    expect(rows.find((r) => r.name === "Visitor Chair")!.sku).toBe("FN-720");
  });

  it("embeds the code with the name and description", () => {
    expect(productText({ name: "Visitor Chair", sku: "FN-720", description: "A chair." })).toBe("Visitor Chair (FN-720). A chair.");
    expect(productText({ name: "Visitor Chair", sku: null, description: "A chair." })).toBe("Visitor Chair. A chair.");
  });

  it("finds a product by its exact code, ahead of products with a similar code", async () => {
    const hits = await withTenant(SHARED(), { orgId: a }, (db) => searchProductsByWords(db, a, "is FN-720 in stock", 5));
    expect(hits[0]).toMatchObject({ name: "Visitor Chair", sku: "FN-720" });
    expect(hits.map((h) => h.name)).not.toContain("Ergonomic Mesh Chair"); // FN-710
  });

  it("never finds another company's code", async () => {
    const mine = await withTenant(SHARED(), { orgId: b }, (db) => searchProductsByWords(db, b, "ZZ-999", 5));
    expect(mine.map((h) => h.name)).toEqual(["Visitor Chair"]);
    const theirs = await withTenant(SHARED(), { orgId: a }, (db) => searchProductsByWords(db, a, "ZZ-999", 5));
    expect(theirs).toEqual([]);
  });

  it("merges both searches: a code is found by words, a need by meaning", async () => {
    const run = (query: string) =>
      withTenant(SHARED(), { orgId: a }, async (db) => {
        const [vector] = (await testEmbedder.embed([query])) as [number[]];
        return searchProductsHybrid(db, a, testEmbedder.model, vector, query, 3);
      });

    const code = await run("LT-210");
    expect(code.status).toBe("ok");
    if (code.status !== "ok") return;
    expect(code.hits[0]).toMatchObject({ name: "LED Desk Lamp", sku: "LT-210" });
    expect(code.hits[0]!.matched_by).toContain("words");

    const need = await run("lighting for a whole meeting room");
    if (need.status !== "ok") throw new Error(need.status);
    expect(need.hits[0]).toMatchObject({ name: "Ceiling Panel Light", matched_by: ["meaning"] });
    expect(need.hits[0]!.similarity).toBeGreaterThanOrEqual(need.threshold);

    const nothing = await run("a forklift for loading trucks");
    if (nothing.status !== "ok") throw new Error(nothing.status);
    expect(nothing.hits).toEqual([]);
  });
});
