import type { Db } from "../db/client.ts";
import { type Embedder, toVectorLiteral } from "./embed.ts";
import { type PolicyDocument, passageText } from "./split.ts";

// Loading passages and product embeddings into Postgres.
//
// Every function here takes a Db that is ALREADY inside a transaction acting
// for one company (inTenant / withTenant / forTenant), and writes only that
// company's rows: org_id comes from the caller's tenant, and row-level
// security's WITH CHECK refuses a row for any other company. Nothing here
// picks a company itself.

export type LoadedDocument = { documentId: string; file: string; title: string; passages: number };

// Embeds a document's passages: the title and the rule together (passageText).
// Call it BEFORE opening the transaction that stores them, so no database
// connection waits on the model, and a failing model call changes nothing.
export async function embedPolicyDocument(doc: PolicyDocument, embedder: Embedder): Promise<number[][]> {
  return embedder.embed(doc.passages.map((p) => passageText(doc.title, p)));
}

// Replaces one document and all its passages for the company: the old version
// is deleted (its passages go with it, ON DELETE CASCADE) and the new one
// inserted, in the caller's transaction, so a search never sees half of each.
export async function storePolicyDocument(
  db: Db,
  orgId: string,
  doc: PolicyDocument,
  vectors: readonly (readonly number[])[],
  model: string,
  updatedBy: string,
): Promise<LoadedDocument> {
  if (vectors.length !== doc.passages.length) throw new Error(`${doc.file}: ${vectors.length} embeddings for ${doc.passages.length} passages.`);
  await db.query("DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2", [orgId, doc.documentId]);
  await db.query(
    "INSERT INTO policy_documents (org_id, document_id, title, file, updated_by) VALUES ($1, $2, $3, $4, $5)",
    [orgId, doc.documentId, doc.title, doc.file, updatedBy],
  );
  // One statement for all passages: unnest turns the parallel arrays into rows.
  await db.query(
    `INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
     SELECT $1, $2, p.line, p.content, p.embedding::vector, $3
       FROM unnest($4::int[], $5::text[], $6::text[]) AS p (line, content, embedding)`,
    [orgId, doc.documentId, model, doc.passages.map((p) => p.line), doc.passages.map((p) => p.content), vectors.map(toVectorLiteral)],
  );
  return { documentId: doc.documentId, file: doc.file, title: doc.title, passages: doc.passages.length };
}

// Both in one: for the embed script and the tests, where the model call can
// happen inside the transaction without holding up anyone else.
export async function replacePolicyDocument(
  db: Db,
  orgId: string,
  doc: PolicyDocument,
  embedder: Embedder,
  updatedBy: string,
): Promise<LoadedDocument> {
  const vectors = await embedPolicyDocument(doc, embedder);
  return storePolicyDocument(db, orgId, doc, vectors, embedder.model, updatedBy);
}

// What the company has stored for a document now, for a preview. null if none.
export async function storedPolicyDocument(db: Db, orgId: string, documentId: string): Promise<{ title: string; passages: number } | null> {
  const { rows } = await db.query<{ title: string; passages: number }>(
    `SELECT d.title, count(p.line)::int AS passages
       FROM policy_documents AS d
       LEFT JOIN policy_passages AS p ON p.org_id = d.org_id AND p.document_id = d.document_id
      WHERE d.org_id = $1 AND d.document_id = $2
      GROUP BY d.title`,
    [orgId, documentId],
  );
  return rows[0] ?? null;
}

// The text a product is searched by: its name, its code if it has one, and
// its description. The code is in it so search by meaning gets a fair try at
// code questions before search by words is compared with it (evals/).
export function productText(p: { name: string; sku: string | null; description: string }): string {
  return p.sku ? `${p.name} (${p.sku}). ${p.description}` : `${p.name}. ${p.description}`;
}

// Embeds the company's products (productText), so find_products can search
// them by meaning. Products with no description are left alone. Returns how
// many were embedded.
export async function embedProductDescriptions(db: Db, orgId: string, embedder: Embedder): Promise<number> {
  const { rows } = await db.query<{ product_id: number; name: string; sku: string | null; description: string }>(
    "SELECT product_id, name, sku, description FROM products WHERE org_id = $1 AND description IS NOT NULL ORDER BY product_id",
    [orgId],
  );
  if (rows.length === 0) return 0;
  const vectors = await embedder.embed(rows.map(productText));
  await db.query(
    `UPDATE products AS p
        SET description_embedding = e.embedding::vector, description_embedding_model = $2
       FROM unnest($3::int[], $4::text[]) AS e (product_id, embedding)
      WHERE p.org_id = $1 AND p.product_id = e.product_id`,
    [orgId, embedder.model, rows.map((r) => r.product_id), vectors.map(toVectorLiteral)],
  );
  return rows.length;
}
