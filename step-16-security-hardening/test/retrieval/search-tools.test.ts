import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import { withDb } from "../../src/db/client";
import { copyDemoCompany } from "../../src/db/seed";
import { withTenant } from "../../src/db/tenant";
import { testEmbedder } from "../../src/retrieval/embed";
import { type PolicyDocument, splitPolicy } from "../../src/retrieval/split";
import { embedProductDescriptions, replacePolicyDocument } from "../../src/retrieval/store";
import { ABSTAIN_MESSAGE } from "../../src/tools/search-sales-policy";
import { callTool, rpc } from "../mcp";
import { type SignedIn, signUpAndConnect } from "../oauth";
import { POLICY_SETS } from "./policy-files";

// search_sales_policy and find_products through the real /mcp endpoint, with
// real tokens, as three companies:
//   A: shared tier, policy set a (20% new-customer limit)
//   B: dedicated tier (its own database), policy set b (10%)
//   C: shared tier, beside A in the same tables, policy set b
// Embeddings come from the test embedder (vitest.config.ts sets EMBEDDINGS=test).

type Company = { user: SignedIn; orgId: string; tier: "shared" | "dedicated"; docs: PolicyDocument[] };

type Passage = { document_id: string; file: string; line: number; content: string; similarity: number };
type PolicyResult = { abstained: boolean; message: string | null; passages: Passage[]; best_similarity: number | null };
type ProductResult = {
  abstained: boolean;
  message: string | null;
  products: { name: string; sku: string | null; similarity: number | null; matched_by: string[] }[];
};

const ownerUrl = (c: Company) => (c.tier === "dedicated" ? env.TEST_OWNER_DEDICATED_DATABASE_URL : env.TEST_OWNER_DATABASE_URL);

async function makeCompany(name: string, tier: Company["tier"], set: keyof typeof POLICY_SETS | null): Promise<Company> {
  const user = await signUpAndConnect(name);
  const orgId = user.claims.org_id as string;
  if (tier === "dedicated") {
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId }, (db) =>
      db.query("INSERT INTO tenants (org_id, tier, database_binding) VALUES ($1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')", [orgId]),
    );
  }
  const docs = set ? Object.entries(POLICY_SETS[set]).map(([file, text]) => splitPolicy(file, text)) : [];
  const c: Company = { user, orgId, tier, docs };
  await withDb(ownerUrl(c), (db) => copyDemoCompany(db, orgId));
  if (set) {
    await withTenant(ownerUrl(c), { orgId }, async (db) => {
      for (const doc of docs) await replacePolicyDocument(db, orgId, doc, testEmbedder, "test");
      await embedProductDescriptions(db, orgId, testEmbedder);
    });
  }
  return c;
}

const co = {} as Record<"A" | "B" | "C", Company>;

beforeAll(async () => {
  [co.A, co.B, co.C] = await Promise.all([
    makeCompany("Search A", "shared", "a"),
    makeCompany("Search B", "dedicated", "b"),
    makeCompany("Search C", "shared", "b"),
  ]);
});

async function ask(c: Company, question: string, extra: Record<string, unknown> = {}): Promise<PolicyResult> {
  const reply = await callTool("search_sales_policy", { question, ...extra }, 1, c.user.accessToken);
  expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
  return reply.result.structuredContent as PolicyResult;
}

describe("search_sales_policy", () => {
  it("cites each company's own discount rule for the same question", async () => {
    const question = "What's the most discount I can give a new customer?";
    const [a, b, c] = await Promise.all([ask(co.A, question), ask(co.B, question), ask(co.C, question)]);
    for (const r of [a, b, c]) {
      expect(r.abstained).toBe(false);
      expect(r.passages[0]).toMatchObject({ file: "discounts.md", line: 4 });
    }
    expect(a.passages[0]!.content).toMatch(/20% off the Saffron/);
    expect(b.passages[0]!.content).toMatch(/10% off the Indigo/);
    expect(c.passages[0]!.content).toMatch(/10% off the Indigo/);
  });

  it("returns at most three passages, closest first, each with document, line and similarity", async () => {
    const r = await ask(co.A, "Can a customer send back an opened item?");
    expect(r.passages.length).toBeGreaterThan(0);
    expect(r.passages.length).toBeLessThanOrEqual(3);
    expect(r.passages[0]).toMatchObject({ document_id: "returns", file: "returns.md" });
    const sims = r.passages.map((p) => p.similarity);
    expect([...sims].sort((x, y) => y - x)).toEqual(sims);
    for (const p of r.passages) expect(p.similarity).toBeGreaterThanOrEqual(0.3);
  });

  it("finds a rule worded differently from the question (PO, purchase order)", async () => {
    const r = await ask(co.A, "Who approves a PO that goes over the customer's limit?");
    expect(r.passages[0]).toMatchObject({ file: "credit-terms.md", line: 6 });
  });

  it("abstains on questions the policies don't answer", async () => {
    for (const question of ["What is the capital of France?", "Which football team won the league?"]) {
      const r = await ask(co.A, question);
      expect(r).toMatchObject({ abstained: true, passages: [], message: ABSTAIN_MESSAGE });
      expect(r.best_similarity).toBeLessThan(0.3);
    }
  });

  it("never returns another company's passage, on either tier", async () => {
    // Every rule of every other company, word for word: the closest possible
    // match. Each passage that comes back must be one of the asker's own rules.
    for (const asker of [co.A, co.B, co.C]) {
      const own = new Set(asker.docs.flatMap((d) => d.passages.map((p) => `${d.file}:${p.line}:${p.content}`)));
      const questions = [co.A, co.B, co.C]
        .filter((other) => other !== asker)
        .flatMap((other) => other.docs.flatMap((d) => d.passages.map((p) => p.content)));
      const replies = await Promise.all([...new Set(questions)].map((q) => ask(asker, q)));
      for (const r of replies) {
        for (const p of r.passages) expect(own.has(`${p.file}:${p.line}:${p.content}`), `${p.file}:${p.line} ${p.content}`).toBe(true);
      }
    }
    // The sharpest case: A's 20% rule asked by B and C, who must get their 10%.
    const twenty = co.A.docs.find((d) => d.documentId === "discounts")!.passages[0]!.content;
    for (const asker of [co.B, co.C]) {
      const r = await ask(asker, twenty);
      expect(JSON.stringify(r)).not.toContain("20%");
      expect(JSON.stringify(r)).not.toContain("Saffron");
    }
  });

  it("refuses a company smuggled into the arguments, and searches nothing", async () => {
    const question = "What's the most discount I can give a new customer?";
    const reply = await callTool("search_sales_policy", { question, org_id: co.A.orgId, orgId: co.A.orgId, company: co.A.orgId }, 1, co.B.user.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/Unrecognized key/);
    expect(reply.result.structuredContent).toBeUndefined();
  });

  it("abstains, saying so, for a company with no policies yet", async () => {
    const empty = await makeCompany("Search empty", "shared", null);
    const r = await ask(empty, "What's the most discount I can give a new customer?");
    expect(r.abstained).toBe(true);
    expect(r.passages).toEqual([]);
    expect(r.message).toMatch(/no sales policies loaded/);
  });

  it("refuses to compare with passages embedded by another model", async () => {
    const c = await makeCompany("Search other model", "shared", null);
    const doc = splitPolicy("discounts.md", POLICY_SETS.a["discounts.md"]);
    const otherModel = { model: "some-other-model", embed: testEmbedder.embed };
    await withTenant(env.TEST_OWNER_DATABASE_URL, { orgId: c.orgId }, (db) => replacePolicyDocument(db, c.orgId, doc, otherModel, "test"));
    const reply = await callTool("search_sales_policy", { question: "new customer discount" }, 1, c.user.accessToken);
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toMatch(/embedded with some-other-model.*can't be compared/);
  });

  it("refuses a question that is empty or too long", async () => {
    for (const question of ["", "a".repeat(501)]) {
      const reply = await callTool("search_sales_policy", { question }, 1, co.A.user.accessToken);
      expect(reply.result.isError).toBe(true);
    }
  });
});

describe("find_products", () => {
  const find = async (c: Company, query: string, limit?: number) => {
    const reply = await callTool("find_products", { query, ...(limit ? { limit } : {}) }, 1, c.user.accessToken);
    expect(reply.result.isError, JSON.stringify(reply.result.content)).toBeFalsy();
    return reply.result.structuredContent as ProductResult;
  };

  it("finds products by what they are for", async () => {
    expect((await find(co.A, "an adjustable chair for long working days")).products[0]!.name).toBe("Ergonomic Mesh Chair");
    expect((await find(co.B, "somewhere to keep paper files and records safe")).products[0]!.name).toBe("Steel Filing Cabinet");
  });

  it("abstains when the catalog has nothing close", async () => {
    const r = await find(co.A, "something for keeping vaccines cold");
    expect(r).toMatchObject({ abstained: true, products: [] });
  });

  it("returns only the company's own products", async () => {
    // Mark B's product names; A and C must never see the mark.
    await withTenant(ownerUrl(co.B), { orgId: co.B.orgId }, (db) =>
      db.query("UPDATE products SET name = 'Zz-SB ' || name WHERE org_id = $1 AND name NOT LIKE 'Zz-SB %'", [co.B.orgId]),
    );
    for (const asker of [co.A, co.C]) {
      const r = await find(asker, "Zz-SB Ergonomic Mesh Chair", 5);
      expect(JSON.stringify(r)).not.toContain("Zz-SB");
    }
    expect((await find(co.B, "an adjustable chair for long working days")).products[0]!.name).toBe("Zz-SB Ergonomic Mesh Chair");
  });

  it("finds a product by its code, which search by meaning alone misses", async () => {
    for (const c of [co.A, co.B]) {
      const r = await find(c, "is FN-720 in stock");
      expect(r.abstained).toBe(false);
      expect(r.products[0]).toMatchObject({ sku: "FN-720", matched_by: expect.arrayContaining(["words"]) });
      expect(r.products[0]!.name).toMatch(/Visitor Chair$/);
    }
  });

  it("respects the limit", async () => {
    expect((await find(co.A, "office furniture", 1)).products.length).toBeLessThanOrEqual(1);
  });
});

describe("tool listing", () => {
  it("marks both search tools read-only and tells the model to cite", async () => {
    const reply = await rpc<{ tools: { name: string; description: string; annotations?: Record<string, boolean> }[] }>("tools/list", {}, 1, co.A.user.accessToken);
    for (const name of ["search_sales_policy", "find_products"]) {
      const tool = reply.result!.tools.find((t) => t.name === name)!;
      expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false, openWorldHint: false });
    }
    const policy = reply.result!.tools.find((t) => t.name === "search_sales_policy")!;
    expect(policy.description).toMatch(/cite the file and line/);
    expect(policy.description).toMatch(/never answer it from memory/);
  });
});
