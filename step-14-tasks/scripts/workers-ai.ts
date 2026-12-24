// The embedder the Node scripts use (npm run embed, npm run eval:retrieval):
// Workers AI's bge-m3, the model the Worker uses, called over HTTPS with an
// API token from the git-ignored file .dev.vars.workers-ai:
//
//   WORKERS_AI_ACCOUNT_ID=<your Cloudflare account ID>
//   WORKERS_AI_API_TOKEN=<a token with Workers AI Read and Edit>
//
// The name is WORKERS_AI_API_TOKEN, never CLOUDFLARE_API_TOKEN: cf (and Wrangler) use
// a CLOUDFLARE_API_TOKEN it finds for deploys too, and this token should only
// ever be able to run models.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { type Embedder, workersAiRestEmbedder } from "../src/retrieval/embed.ts";

export const TOKEN_FILE = ".dev.vars.workers-ai";

export function workersAiFromFile(): Embedder {
  let values: Record<string, string | undefined>;
  try {
    values = parseEnv(readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    throw new Error(`Can't read ${TOKEN_FILE}. Create it with WORKERS_AI_ACCOUNT_ID= and WORKERS_AI_API_TOKEN= lines (see scripts/workers-ai.ts).`);
  }
  const accountId = values.WORKERS_AI_ACCOUNT_ID;
  const apiToken = values.WORKERS_AI_API_TOKEN;
  if (!accountId || !apiToken) throw new Error(`Set both WORKERS_AI_ACCOUNT_ID and WORKERS_AI_API_TOKEN in ${TOKEN_FILE}.`);
  return workersAiRestEmbedder({ accountId, apiToken });
}
