import { env } from "cloudflare:workers";
import { type Embedder, embedderFor } from "./embed";

// The only file that reads the AI binding from env. It hands on the two values
// the embedding code needs, never env itself, which also holds every secret
// (ARCHITECTURE.md, rule 3). It isn't in embed.ts because the Node scripts use
// that file too, and env exists only in the Workers runtime.

// EMBEDDINGS is set only by vitest.config.ts, so the Env type doesn't list it.
type TestSetting = { EMBEDDINGS?: string };

/** The embedder every search tool uses. */
export function workerEmbedder(): Embedder {
  return embedderFor({ AI: env.AI, EMBEDDINGS: (env as TestSetting).EMBEDDINGS });
}
