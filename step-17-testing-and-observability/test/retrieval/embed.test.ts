import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  BGE_M3,
  checkEmbeddings,
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  embedderFor,
  TEST_EMBEDDER,
  testEmbedder,
  testTokens,
  toVectorLiteral,
  workersAiEmbedder,
  workersAiRestEmbedder,
} from "../../src/retrieval/embed";

function cosine(a: number[], b: number[]): number {
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot / (Math.hypot(...a) * Math.hypot(...b));
}

const vectorOf = (n: number, value = 0.01) => new Array<number>(n).fill(value);

describe("checkEmbeddings fails loudly", () => {
  it("accepts one 1,024-number vector per text", () => {
    expect(checkEmbeddings("m", ["a", "b"], [vectorOf(1024), vectorOf(1024)])).toHaveLength(2);
  });
  it("refuses a wrong-sized vector", () => {
    expect(() => checkEmbeddings("m", ["a"], [vectorOf(768)])).toThrow(/768 numbers for text 1; expected 1024/);
  });
  it("refuses a missing vector", () => {
    expect(() => checkEmbeddings("m", ["a", "b"], [vectorOf(1024)])).toThrow(/1 vectors for 2 texts/);
  });
  it("refuses something that isn't numbers", () => {
    expect(() => checkEmbeddings("m", ["a"], [[...vectorOf(1023), Number.NaN]])).toThrow(EmbeddingError);
    expect(() => checkEmbeddings("m", ["a"], "nope")).toThrow(/no list of vectors/);
  });
});

describe("the Workers AI embedders", () => {
  it("calls bge-m3 through the binding and checks the answer", async () => {
    const calls: unknown[] = [];
    const ai = { run: async (model: string, input: { text: string[] }) => (calls.push([model, input]), { data: input.text.map(() => vectorOf(1024)) }) };
    const vectors = await workersAiEmbedder(ai).embed(["one", "two"]);
    expect(vectors).toHaveLength(2);
    expect(calls).toEqual([[BGE_M3, { text: ["one", "two"] }]]);
  });

  it("fails loudly when the binding returns the wrong size", async () => {
    const ai = { run: async () => ({ data: [vectorOf(384)] }) };
    await expect(workersAiEmbedder(ai).embed(["one"])).rejects.toThrow(/384 numbers/);
  });

  it("sends at most 50 texts per call", async () => {
    const sizes: number[] = [];
    const ai = { run: async (_m: string, input: { text: string[] }) => (sizes.push(input.text.length), { data: input.text.map(() => vectorOf(1024)) }) };
    await workersAiEmbedder(ai).embed(Array.from({ length: 120 }, (_, i) => `text ${i}`));
    expect(sizes).toEqual([50, 50, 20]);
  });

  it("calls the REST endpoint with the token and reads result.data", async () => {
    let seen: { url: string; auth: string | null } | undefined;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      seen = { url, auth: new Headers(init.headers).get("Authorization") };
      return Response.json({ success: true, result: { data: [vectorOf(1024)], shape: [1, 1024] } });
    }) as unknown as typeof fetch;
    const embedder = workersAiRestEmbedder({ accountId: "acc123", apiToken: "tok", fetch: fakeFetch });
    expect(await embedder.embed(["hello"])).toHaveLength(1);
    expect(seen).toEqual({ url: "https://api.cloudflare.com/client/v4/accounts/acc123/ai/run/@cf/baai/bge-m3", auth: "Bearer tok" });
  });

  it("explains a refused token", async () => {
    const fakeFetch = (async () => Response.json({ success: false, errors: [{ message: "Authentication error" }] }, { status: 401 })) as unknown as typeof fetch;
    await expect(workersAiRestEmbedder({ accountId: "a", apiToken: "bad", fetch: fakeFetch }).embed(["x"])).rejects.toThrow(
      /401: Authentication error\. Check WORKERS_AI_API_TOKEN/,
    );
  });
});

describe("the test embedder (test-lexicon-v1)", () => {
  it("gives 1,024 numbers of unit length, the same every time", async () => {
    const [a] = await testEmbedder.embed(["Discounts: a new customer may get up to 20% off"]);
    const [b] = await testEmbedder.embed(["Discounts: a new customer may get up to 20% off"]);
    expect(a).toHaveLength(EMBEDDING_DIMENSIONS);
    expect(a).toEqual(b);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 10);
    expect(testEmbedder.model).toBe(TEST_EMBEDDER);
  });

  it("maps everyday words to the policies' words", () => {
    expect(testTokens("Can I send it back?")).toContain("return");
    expect(testTokens("PO over the limit")).toContain("purchase_order");
    expect(testTokens("15% off for a first-time buyer")).toEqual(expect.arrayContaining(["discount", "new", "customer"]));
  });

  it("puts a question closer to the rule that answers it than to an unrelated rule", async () => {
    const [question, discount, returns] = await testEmbedder.embed([
      "How much off can I give a first-time buyer?",
      "Discounts: A new customer may get up to 20% off the list price on their first order.",
      "Returns: Unopened items may be returned within 14 days of delivery for a full refund.",
    ]);
    expect(cosine(question!, discount!)).toBeGreaterThan(cosine(question!, returns!) + 0.2);
  });

  it("still gives a direction to text with no known words", async () => {
    const [v] = await testEmbedder.embed(["???"]);
    expect(Math.hypot(...v!)).toBeCloseTo(1, 10);
  });
});

describe("embedderFor", () => {
  it("uses the test embedder in tests, never the AI binding", () => {
    expect(env.EMBEDDINGS).toBe("test");
    expect(embedderFor(env).model).toBe(TEST_EMBEDDER);
  });
  it("uses bge-m3 otherwise", () => {
    expect(embedderFor({ AI: env.AI }).model).toBe(BGE_M3);
  });
});

describe("toVectorLiteral", () => {
  it("writes pgvector's text form", () => {
    expect(toVectorLiteral([0.5, -1, 2])).toBe("[0.5,-1,2]");
  });
});
