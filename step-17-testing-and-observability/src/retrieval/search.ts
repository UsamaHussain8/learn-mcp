import type { Db } from "../db/client.ts";
import { BGE_M3, TEST_EMBEDDER, toVectorLiteral } from "./embed.ts";

// Search by meaning, for one company (book lessons 19.13 to 19.15).
//
// Every function here runs on a Db that is already inside a transaction
// acting for the signed-in company (forTenant), so row-level security shows
// only that company's rows. The queries ALSO say WHERE org_id = $1, with the
// company from the same tenant: a second, independent guard, and the one the
// query check (test/query-check.test.ts) looks for.
//
// The question is embedded BEFORE the transaction starts (by the tool), so no
// database connection is held open while the model runs.

// The lowest similarity (1 - cosine distance) a passage may have to be
// returned. Below it the search abstains: it says nothing in the policies is
// close enough, rather than offer the nearest wrong rule. Each model spreads
// its scores differently, so each has its own threshold, chosen from the
// question set (npm run eval:retrieval prints a sweep and a suggestion):
// - bge-m3: the book's 0.5 until your measured run says otherwise.
// - the test embedder: the book's 0.3. The question set suggests 0.2 for it
//   (the gap between its best off-topic score, 0.15, and the weakest rule the
//   set needs, 0.25), but at 0.2 "Which football team won the league?" in
//   test/retrieval/search-tools.test.ts gets answered. Two off-topic
//   questions are too few to pick a threshold from alone, so it stays at 0.3,
//   and the baseline records 9 of 10 found with it.
export const POLICY_THRESHOLDS: Readonly<Record<string, number>> = { [BGE_M3]: 0.5, [TEST_EMBEDDER]: 0.3 };
export const PRODUCT_THRESHOLDS: Readonly<Record<string, number>> = { [BGE_M3]: 0.5, [TEST_EMBEDDER]: 0.3 };

// How many passages a search returns at most: enough for the rule and its
// neighbours, small enough for the model's context.
export const TOP_K = 3;

export type PolicyHit = { document_id: string; title: string; file: string; line: number; content: string; similarity: number };
export type ProductHit = { name: string; sku: string | null; category: string; list_price: number; description: string; similarity: number };

// "ok": results (possibly none above the threshold, which is an abstention).
// "empty": the company has nothing searchable yet.
// "model_mismatch": what's stored was embedded with another model, so its
// scores against this question would mean nothing.
export type SearchOutcome<T> =
  | { status: "ok"; hits: T[]; best: number | null; threshold: number }
  | { status: "empty" }
  | { status: "model_mismatch"; stored: string[] };

function thresholdFor(table: Readonly<Record<string, number>>, model: string): number {
  const t = table[model];
  if (t === undefined) throw new Error(`No similarity threshold is set for the model ${model}.`);
  return t;
}

// Rounded for people to read; the cut-off is applied to the exact value.
const round2 = (n: number) => Math.round(n * 100) / 100;

// The nearest rows with their exact similarity and no threshold applied:
// "ok" here means "these are the nearest", not "these are close enough".
// The tools call searchPolicies / searchProducts below, which apply the
// threshold; the question set (scripts/eval-retrieval.ts) calls these to try
// every threshold on one set of results.
export type Nearest<T> = { status: "ok"; rows: T[] } | { status: "empty" } | { status: "model_mismatch"; stored: string[] };

export async function nearestPolicies(db: Db, orgId: string, model: string, question: readonly number[], k = TOP_K): Promise<Nearest<PolicyHit>> {
  // Which models the company's passages were embedded with.
  const models = await db.query<{ embedding_model: string }>(
    "SELECT DISTINCT embedding_model FROM policy_passages WHERE org_id = $1",
    [orgId],
  );
  if (models.rows.length === 0) return { status: "empty" };
  if (!models.rows.some((r) => r.embedding_model === model)) {
    return { status: "model_mismatch", stored: models.rows.map((r) => r.embedding_model) };
  }

  // If the planner uses the HNSW index (db/migrations/0011), keep scanning
  // until k of THIS company's passages are found, nearest first. Without it,
  // the index hands back its 40 nearest from all companies, the company
  // filter removes the others, and a small company can get none back and
  // abstain wrongly. For this transaction only, like the company setting.
  // Needs pgvector 0.8 or later (Neon has it).
  await db.query("SELECT set_config('hnsw.iterative_scan', 'strict_order', true)");

  // The nearest passages first. ORDER BY the distance itself, with a LIMIT,
  // is the shape the vector index serves.
  const { rows } = await db.query<PolicyHit>(
    `SELECT p.document_id, d.title, d.file, p.line, p.content,
            1 - (p.embedding <=> $2::vector) AS similarity
       FROM policy_passages AS p
       JOIN policy_documents AS d ON d.org_id = p.org_id AND d.document_id = p.document_id
      WHERE p.org_id = $1 AND p.embedding_model = $3
      ORDER BY p.embedding <=> $2::vector
      LIMIT $4`,
    [orgId, toVectorLiteral(question), model, k],
  );
  return { status: "ok", rows };
}

export async function nearestProducts(db: Db, orgId: string, model: string, query: readonly number[], limit: number): Promise<Nearest<ProductHit>> {
  const models = await db.query<{ description_embedding_model: string }>(
    "SELECT DISTINCT description_embedding_model FROM products WHERE org_id = $1 AND description_embedding_model IS NOT NULL",
    [orgId],
  );
  if (models.rows.length === 0) return { status: "empty" };
  if (!models.rows.some((r) => r.description_embedding_model === model)) {
    return { status: "model_mismatch", stored: models.rows.map((r) => r.description_embedding_model) };
  }

  const { rows } = await db.query<ProductHit>(
    `SELECT p.name, p.sku, c.name AS category, p.list_price::float8 AS list_price, p.description,
            1 - (p.description_embedding <=> $2::vector) AS similarity
       FROM products AS p
       JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id
      WHERE p.org_id = $1 AND p.description_embedding_model = $3
      ORDER BY p.description_embedding <=> $2::vector
      LIMIT $4`,
    [orgId, toVectorLiteral(query), model, limit],
  );
  return { status: "ok", rows };
}

// Keeps the rows at or above the threshold. None left is an abstention.
function cutOff<T extends { similarity: number }>(nearest: Nearest<T>, threshold: number): SearchOutcome<T> {
  if (nearest.status !== "ok") return nearest;
  const best = nearest.rows[0]?.similarity ?? null;
  const hits = nearest.rows.filter((r) => r.similarity >= threshold).map((r) => ({ ...r, similarity: round2(r.similarity) }));
  return { status: "ok", hits, best: best === null ? null : round2(best), threshold };
}

export async function searchPolicies(db: Db, orgId: string, model: string, question: readonly number[]): Promise<SearchOutcome<PolicyHit>> {
  const threshold = thresholdFor(POLICY_THRESHOLDS, model);
  return cutOff(await nearestPolicies(db, orgId, model, question), threshold);
}

export async function searchProducts(
  db: Db,
  orgId: string,
  model: string,
  query: readonly number[],
  limit: number,
): Promise<SearchOutcome<ProductHit>> {
  const threshold = thresholdFor(PRODUCT_THRESHOLDS, model);
  return cutOff(await nearestProducts(db, orgId, model, query, limit), threshold);
}

// Search by words (book lesson 19.14): Postgres full-text search over each
// product's code and name. It finds what has no meaning to learn from, such
// as "FN-720", which search by meaning blurs.
//
// The 'simple' configuration keeps every word as written (no stemming, no
// stop words), which is what codes need. The words are joined with "or", so
// "price of FN-720" still finds FN-720; the product matching more of them
// ranks higher. websearch_to_tsquery never fails on odd input, and the query
// is a parameter, never pasted into the SQL.
export type WordHit = Omit<ProductHit, "similarity"> & { rank: number };

export function wordQuery(text: string): string {
  return (text.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []).join(" or ");
}

export async function searchProductsByWords(db: Db, orgId: string, query: string, limit: number): Promise<WordHit[]> {
  const words = wordQuery(query);
  if (!words) return [];
  const { rows } = await db.query<WordHit>(
    `SELECT p.name, p.sku, c.name AS category, p.list_price::float8 AS list_price, p.description,
            ts_rank(to_tsvector('simple', coalesce(p.sku, '') || ' ' || p.name), q) AS rank
       FROM products AS p
       JOIN categories AS c ON c.org_id = p.org_id AND c.category_id = p.category_id,
            websearch_to_tsquery('simple', $2) AS q
      WHERE p.org_id = $1 AND to_tsvector('simple', coalesce(p.sku, '') || ' ' || p.name) @@ q
      ORDER BY rank DESC, p.name
      LIMIT $3`,
    [orgId, words, limit],
  );
  return rows;
}

// Reciprocal rank fusion (book lesson 19.14): each item scores
// 1 / (60 + its place) in every list it appears in, and the scores are
// added. Places, not raw scores, are compared, because a similarity and a
// text rank are on different scales. 60 keeps one first place from
// outweighing everything else.
export const RRF_K = 60;

export function fuseByRank<T>(lists: readonly (readonly T[])[], key: (item: T) => string, k = RRF_K): { item: T; score: number }[] {
  const scores = new Map<string, { item: T; score: number }>();
  for (const list of lists) {
    list.forEach((item, i) => {
      const id = key(item);
      const entry = scores.get(id) ?? { item, score: 0 };
      entry.score += 1 / (k + i + 1);
      scores.set(id, entry);
    });
  }
  return [...scores.values()].sort((a, b) => b.score - a.score);
}

// find_products' search: by meaning and by words, merged by rank. Added
// because the question set showed it (evals/retrieval.json): search by
// meaning missed every product-code question, search by words found them,
// and merged they lost none of the questions meaning already got right.
//
// Each list is cut first: meaning at its threshold, words to real matches.
// So the search still abstains when neither finds anything close.
export type HybridHit = Omit<ProductHit, "similarity"> & {
  similarity: number | null;
  matched_by: ("meaning" | "words")[];
};

// How many candidates each list contributes before they are merged.
const CANDIDATES = 10;

export async function searchProductsHybrid(
  db: Db,
  orgId: string,
  model: string,
  vector: readonly number[],
  query: string,
  limit: number,
): Promise<SearchOutcome<HybridHit>> {
  const meaning = await searchProducts(db, orgId, model, vector, CANDIDATES);
  if (meaning.status !== "ok") return meaning;
  const words = await searchProductsByWords(db, orgId, query, CANDIDATES);

  const byMeaning = new Map(meaning.hits.map((h) => [h.name, h]));
  const byWords = new Set(words.map((h) => h.name));
  const hits = fuseByRank<Omit<ProductHit, "similarity">>([meaning.hits, words], (h) => h.name)
    .slice(0, limit)
    .map(({ item }): HybridHit => ({
      name: item.name,
      sku: item.sku,
      category: item.category,
      list_price: item.list_price,
      description: item.description,
      similarity: byMeaning.get(item.name)?.similarity ?? null,
      matched_by: [...(byMeaning.has(item.name) ? ["meaning" as const] : []), ...(byWords.has(item.name) ? ["words" as const] : [])],
    }));
  return { status: "ok", hits, best: meaning.best, threshold: meaning.threshold };
}
