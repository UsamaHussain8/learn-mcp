import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { Db } from "../../src/db/client";
import { withTenant } from "../../src/db/tenant";
import { EMBEDDING_DIMENSIONS, TEST_EMBEDDER, toVectorLiteral } from "../../src/retrieval/embed";
import { nearestPolicies } from "../../src/retrieval/search";

// The HNSW index (db/migrations/0011) is approximate and checks the company
// filter after it finds candidates. These tests make the planner use it and
// check a small company still gets its own three nearest passages: the
// iterative scan in nearestPolicies is what makes that true.

const OWNER = () => env.TEST_OWNER_DATABASE_URL;
const SHARED = () => env.HYPERDRIVE.connectionString;

const newOrg = () => `org${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`;

// Deterministic pseudo-random vectors, so a failure can be reproduced.
// Rounded to 4 decimals: pgvector stores 32-bit floats anyway, and the shorter
// text cuts the 1,500-passage upload to Neon to about a third (31 MB to 11 MB).
// Rounding doesn't change the small company's three nearest passages: they
// are the same lines, and the gap at the cut (about 0.0017 in cosine
// distance) is far bigger than anything rounding moves.
function vectors(count: number, seed: number): number[][] {
  let x = seed >>> 0 || 1;
  const next = () => Math.round((((x = Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0) / 2 ** 32 - 0.5) * 1e4) / 1e4;
  return Array.from({ length: count }, () => Array.from({ length: EMBEDDING_DIMENSIONS }, next));
}

async function addPassages(orgId: string, vs: number[][]): Promise<void> {
  await withTenant(OWNER(), { orgId }, async (db) => {
    await db.query("INSERT INTO policy_documents (org_id, document_id, title, file, updated_by) VALUES ($1, 'bulk', 'Bulk', 'bulk.md', 'test')", [orgId]);
    await db.query(
      `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
       SELECT $1, 'bulk', n, 'rule ' || n, e::vector, $2 FROM unnest($3::text[]) WITH ORDINALITY AS t (e, n)`,
      [orgId, TEST_EMBEDDER, vs.map(toVectorLiteral)],
    );
  });
}

// Steers the planner away from the exact scan (sorting the company's rows),
// so it takes the HNSW index, as it would for a much bigger table.
async function preferIndex(db: Db): Promise<void> {
  for (const setting of ["enable_sort", "enable_seqscan", "enable_bitmapscan"]) await db.query(`SELECT set_config($1, 'off', true)`, [setting]);
}

describe("search with the HNSW index", () => {
  const small = newOrg();
  const big = newOrg();
  const query = vectors(1, 7)[0]!;

  // Loading 1,512 passages into a remote Neon branch (and updating the HNSW
  // index for each) can take about a minute on a slow connection, so this one
  // hook gets 3 minutes instead of the suite's 60 seconds.
  beforeAll(async () => {
    await addPassages(big, vectors(1500, 1)); // a large company beside...
    await addPassages(small, vectors(12, 2)); // ...a small one, in the same table
  }, 180_000);

  it("is used by the planner when the exact scan is ruled out", async () => {
    const plan = await withTenant(SHARED(), { orgId: small }, async (db) => {
      await preferIndex(db);
      const { rows } = await db.query<{ "QUERY PLAN": string }>(
        "EXPLAIN SELECT line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3",
        [small, toVectorLiteral(query)],
      );
      return rows.map((r) => r["QUERY PLAN"]).join("\n");
    });
    expect(plan).toMatch(/Index Scan using policy_passages_embedding_hnsw/);
  });

  it("still returns the small company's own three nearest passages, the same as an exact search", async () => {
    const exact = await withTenant(SHARED(), { orgId: small }, async (db) =>
      (await db.query<{ line: number }>("SELECT line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3", [small, toVectorLiteral(query)])).rows.map(
        (r) => r.line,
      ),
    );
    const viaIndex = await withTenant(SHARED(), { orgId: small }, async (db) => {
      await preferIndex(db);
      const n = await nearestPolicies(db, small, TEST_EMBEDDER, query);
      if (n.status !== "ok") throw new Error(n.status);
      return n.rows.map((r) => r.line);
    });
    expect(viaIndex).toEqual(exact);
    expect(viaIndex).toHaveLength(3);
  });

  it("without the iterative scan, the index would lose the small company's passages", async () => {
    // What the iterative scan prevents: the same query with it off. The index
    // hands back its 40 nearest from all 1,512 rows, almost all the big
    // company's, and the company filter leaves fewer than three.
    const lines = await withTenant(SHARED(), { orgId: small }, async (db) => {
      await preferIndex(db);
      await db.query("SELECT set_config('hnsw.iterative_scan', 'off', true)");
      const { rows } = await db.query<{ line: number }>(
        "SELECT line FROM policy_passages WHERE org_id = $1 ORDER BY embedding <=> $2::vector LIMIT 3",
        [small, toVectorLiteral(query)],
      );
      return rows;
    });
    expect(lines.length).toBeLessThan(3);
  });
});
