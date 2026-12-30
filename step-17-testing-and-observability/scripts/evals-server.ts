// What the evals need from the staging server: its address, the token from
// npm run evals:login, and its tool definitions exactly as a client gets them.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { z } from "zod";

// The staging server. Set EVAL_SERVER_URL to test another deployment.
export const SERVER_URL = process.env.EVAL_SERVER_URL ?? "https://learn-mcp-step-17.usamahussain3.workers.dev/mcp";
export const TOKEN_FILE = ".dev.vars.evals";
// The two test users' tokens for npm run verify:oracle.
export const VERIFY_TOKEN_FILE = ".dev.vars.verify";

export function fromFile(file: string, name: string, hint: string): string {
  let value: string | undefined;
  try {
    value = parseEnv(readFileSync(file, "utf8"))[name];
  } catch {
    // Handled below: a missing file and a missing line need the same advice.
  }
  if (!value) throw new Error(`${name} is not in ${file}. ${hint}`);
  return value;
}

// Only the fields the evals use; the rest of each definition is dropped.
const ToolDefinition = z.object({
  name: z.string(),
  description: z.string().default(""),
  inputSchema: z.looseObject({ type: z.literal("object") }),
  annotations: z.object({ readOnlyHint: z.boolean().optional() }).optional(),
  _meta: z
    .object({
      ui: z.object({ resourceUri: z.string().optional() }).optional(),
      securitySchemes: z.array(z.object({ scopes: z.array(z.string()).optional() })).optional(),
    })
    .optional(),
});
export type ToolDefinition = z.infer<typeof ToolDefinition>;

export const Definitions = z.object({ source: z.string(), instructions: z.string(), tools: z.array(ToolDefinition).min(1) });
export type Definitions = z.infer<typeof Definitions>;

const VERSION = "2026-07-28";

export async function call(method: string, params: Record<string, unknown>, token: string): Promise<Record<string, unknown>> {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": VERSION,
    "io.modelcontextprotocol/clientInfo": { name: "stockroom-evals", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const response = await fetch(SERVER_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
      "MCP-Protocol-Version": VERSION,
      "Mcp-Method": method,
      // The spec wants the tool's name in a header too.
      ...(method === "tools/call" ? { "Mcp-Name": String(params.name) } : {}),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
  });
  if (response.status === 401) throw new Error("The server refused the token: it lasts an hour. Sign in again with npm run evals:login (for the evals) or npm run verify:login (for the oracle).");
  const raw = await response.text();
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status} from ${SERVER_URL}`);
  // The server may answer as plain JSON or as one SSE "data:" line.
  const body = raw.trimStart().startsWith("{") ? raw : raw.split("\n").find((line) => line.startsWith("data:"))?.slice(5);
  const reply = JSON.parse(body ?? "{}") as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  if (!reply.result) throw new Error(`${method}: ${reply.error?.code} ${reply.error?.message}`);
  return reply.result;
}

// Clients give the model the server's instructions beside its tools, so the
// evals do too: they say when to use list_recent_events and which text to trust.
export async function readDefinitions(token: string): Promise<Definitions> {
  const about = await call("server/discover", {}, token);
  const tools: unknown[] = [];
  let cursor: unknown;
  do {
    const page = await call("tools/list", cursor ? { cursor } : {}, token);
    tools.push(...(page.tools as unknown[]));
    cursor = page.nextCursor;
  } while (cursor);
  return Definitions.parse({ source: SERVER_URL, instructions: about.instructions ?? "", tools });
}

export const widgetOf = (tool: ToolDefinition | undefined): string | null =>
  tool?._meta?.ui?.resourceUri?.replace(/^.*\//, "").replace(/\.html$/, "") ?? null;

// Safe to run for real: the tool says it only reads AND the read scope alone is
// enough for it. The second half keeps out tools like start_order, which read
// but belong to writing.
export const isReadOnly = (tool: ToolDefinition): boolean =>
  tool.annotations?.readOnlyHint === true && (tool._meta?.securitySchemes ?? []).some((s) => s.scopes?.length === 1 && s.scopes[0] === "stockroom:read");
