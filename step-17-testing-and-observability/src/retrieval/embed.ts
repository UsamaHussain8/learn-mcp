import { z } from "zod";

// Embeddings: a model turns each text into 1,024 numbers, placed so that texts
// with similar meaning get similar numbers (book lesson 19.13, field guide F4).
//
// Three embedders share one shape, so the code that loads and searches
// passages never knows which one it has:
// - workersAiEmbedder: the Worker's AI binding (the tools).
// - workersAiRestEmbedder: Workers AI over HTTPS, for the Node scripts on
//   your computer (npm run embed), which have no binding.
// - testEmbedder: no model at all, no network. Unit tests and CI use it.
//
// The question and the passages MUST come from the same model. Each model
// places meanings in its own space: two models can both give 1,024 numbers
// and still put "discount" in completely different places, so comparing a
// question from one with a passage from the other gives a meaningless score.
// That's why every stored embedding records its model's name, and a search
// reads only rows from the model in use.

// bge-m3's embeddings have 1,024 numbers. The vector(1024) columns in
// db/migrations/0009 must match, and so must every vector we store.
export const EMBEDDING_DIMENSIONS = 1024;

// The model the Worker and the scripts use (Workers AI's name for BAAI bge-m3).
export const BGE_M3 = "@cf/baai/bge-m3";

// Not a model: the deterministic test embedder's name, stored like a model's.
export const TEST_EMBEDDER = "test-lexicon-v1";

export type Embedder = {
  // Stored with every embedding, and checked on every search.
  readonly model: string;
  // One embedding per text, in the same order.
  embed(texts: readonly string[]): Promise<number[][]>;
};

export class EmbeddingError extends Error {}

// Fails loudly unless there is exactly one vector per text and every vector
// has exactly 1,024 finite numbers. Cloudflare's model page doesn't state the
// dimensions, and a wrong-sized vector would otherwise fail later in Postgres
// with a less helpful message, or (worse) be compared with the wrong vectors.
export function checkEmbeddings(model: string, texts: readonly string[], vectors: unknown): number[][] {
  if (!Array.isArray(vectors) || vectors.length !== texts.length) {
    const got = Array.isArray(vectors) ? `${vectors.length} vectors` : "no list of vectors";
    throw new EmbeddingError(`${model} returned ${got} for ${texts.length} texts.`);
  }
  vectors.forEach((vector: unknown, i) => {
    if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
      const size = Array.isArray(vector) ? vector.length : "no";
      throw new EmbeddingError(`${model} returned ${size} numbers for text ${i + 1}; expected ${EMBEDDING_DIMENSIONS}.`);
    }
    if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
      throw new EmbeddingError(`${model} returned something other than numbers for text ${i + 1}.`);
    }
  });
  return vectors as number[][];
}

// pgvector reads a vector from text like [0.1,0.2,...]. Pass it as a query
// parameter and cast it with $n::vector; never paste it into the SQL.
export function toVectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

// Workers AI answers text input with { data: number[][], shape, pooling }.
const BgeOutput = z.object({ data: z.array(z.array(z.number())) });

// How many texts go in one call. Each call is also limited by the model's
// context window; our passages are one short rule each, far below it.
const BATCH = 50;

async function inBatches(texts: readonly string[], run: (batch: string[]) => Promise<unknown>): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const answer = await run(texts.slice(i, i + BATCH));
    const parsed = BgeOutput.safeParse(answer);
    if (!parsed.success) throw new EmbeddingError(`${BGE_M3} answered without a data list of embeddings.`);
    out.push(...parsed.data.data);
  }
  return out;
}

// The smallest part of the AI binding we use, so tests can pass a fake.
export type AiRunner = { run(model: typeof BGE_M3, input: { text: string[] }): Promise<unknown> };

// In the Worker: the AI binding (AI in cloudflare.config.ts).
export function workersAiEmbedder(ai: AiRunner): Embedder {
  return {
    model: BGE_M3,
    async embed(texts) {
      if (texts.length === 0) return [];
      return checkEmbeddings(BGE_M3, texts, await inBatches(texts, (text) => ai.run(BGE_M3, { text })));
    },
  };
}

// The REST API's envelope around the model's answer.
const RestEnvelope = z.object({
  success: z.boolean(),
  errors: z.array(z.object({ message: z.string() })).optional(),
  result: z.unknown().optional(),
});

// On your computer: Workers AI over HTTPS, with an API token that has the
// Workers AI Read and Edit permissions. The token comes from a git-ignored
// file, under a name cf and Wrangler don't read (WORKERS_AI_API_TOKEN), so it is
// never picked up for a deploy the way a CLOUDFLARE_API_TOKEN would be.
export function workersAiRestEmbedder(options: { accountId: string; apiToken: string; fetch?: typeof fetch }): Embedder {
  const doFetch = options.fetch ?? fetch;
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(options.accountId)}/ai/run/${BGE_M3}`;
  return {
    model: BGE_M3,
    async embed(texts) {
      if (texts.length === 0) return [];
      const vectors = await inBatches(texts, async (text) => {
        const response = await doFetch(url, {
          method: "POST",
          headers: { Authorization: `Bearer ${options.apiToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ text }),
        });
        const body = RestEnvelope.safeParse(await response.json().catch(() => null));
        if (!response.ok || !body.success || !body.data.success) {
          const why = body.success ? (body.data.errors ?? []).map((e) => e.message).join("; ") : "";
          const hint = response.status === 401 || response.status === 403 ? " Check WORKERS_AI_API_TOKEN (Workers AI Read and Edit) and WORKERS_AI_ACCOUNT_ID." : "";
          throw new EmbeddingError(`Workers AI answered ${response.status}${why ? `: ${why}` : ""}.${hint}`);
        }
        return body.data.result;
      });
      return checkEmbeddings(BGE_M3, texts, vectors);
    },
  };
}

// ---------------------------------------------------------------------------
// The test embedder (test-lexicon-v1)
// ---------------------------------------------------------------------------
//
// Not a model. It turns each word into a fixed position among the 1,024
// numbers, so texts that share words point the same way. A short word list
// maps abbreviations and everyday words to the policies' words ("PO" to
// "purchase order", "send back" to "return"), so the tests can show search
// by meaning working without a network. It shows that retrieval is wired
// correctly; it can't show how good a real model is. npm run eval:retrieval
// measures that with bge-m3.

// Checked in order; multi-word phrases come first.
const LEXICON: readonly (readonly [RegExp, string])[] = [
  [/\bpurchase orders?\b|\bp\.?o\.?s?\b/g, "purchase_order"],
  [/\bsend(?:ing)? (?:it |them )?back\b|\bsent back\b|\bbring back\b|\brefunds?\b|\breturn(?:s|ed|ing)?\b/g, "return"],
  [/\bpay later\b|\bon account\b|\bcredit terms?\b|\bcredit\b/g, "credit"],
  [/\bpercent off\b|\b% off\b|\boff\b|\bdiscounts?\b|\breductions?\b|\bmarkdowns?\b/g, "discount"],
  [/\bbroken\b|\bfaulty\b|\bdefective\b|\bdamaged?\b/g, "faulty"],
  [/\bfirst[- ]time\b|\bnew\b/g, "new"],
  [/\bopened\b|\bunsealed\b|\bopen\b/g, "opened"],
  [/\bbills?\b|\binvoices?\b/g, "invoice"],
  [/\boverdue\b|\blate\b|\bunpaid\b/g, "overdue"],
  [/\bclients?\b|\bcustomers?\b|\bbuyers?\b/g, "customer"],
];

// Words that carry no meaning for this purpose.
const STOPWORDS = new Set(
  "a an and are as at be by can do does for from get got have how i if in into is it its may me my no not of on or our than that the their them then there they this to up us we what when which who will with within you your".split(" "),
);

// FNV-1a: a small, fast hash with the same result everywhere.
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function stem(word: string): string {
  if (word.length > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (word.length > 4 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function testTokens(text: string): string[] {
  let normal = text.toLowerCase();
  for (const [pattern, word] of LEXICON) normal = normal.replace(pattern, ` ${word} `);
  return normal
    .split(/[^a-z0-9_]+/)
    .filter((word) => word.length > 1 && !STOPWORDS.has(word) && !/^\d+$/.test(word))
    .map(stem);
}

function testVector(text: string): number[] {
  const vector = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  for (const token of testTokens(text)) {
    const h = hash(token);
    // The last position is kept for the constant below.
    vector[h % (EMBEDDING_DIMENSIONS - 1)]! += h & 1 ? 1 : -1;
  }
  // A small constant part, so a text with no known words still has a
  // direction (cosine distance to an all-zero vector is undefined).
  vector[EMBEDDING_DIMENSIONS - 1] = 0.1;
  const length = Math.hypot(...vector);
  return vector.map((n) => n / length);
}

export const testEmbedder: Embedder = {
  model: TEST_EMBEDDER,
  async embed(texts) {
    return checkEmbeddings(TEST_EMBEDDER, texts, texts.map(testVector));
  },
};

// The Worker's embedder: the AI binding, unless EMBEDDINGS is "test" (set by
// vitest.config.ts, so tests and CI need no network and no Cloudflare login).
export function embedderFor(settings: { AI: AiRunner; EMBEDDINGS?: string }): Embedder {
  return settings.EMBEDDINGS === "test" ? testEmbedder : workersAiEmbedder(settings.AI);
}
