import { SELF } from "cloudflare:test";
import { expect } from "vitest";

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string; data?: unknown } };

// Sends one JSON-RPC request to the real /mcp endpoint, the same way a client would.
export async function rpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, id = 1): Promise<RpcReply<T>> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  expect(response.status).toBe(200);

  // The handler may answer as plain JSON or as one SSE "data:" line.
  const raw = await response.text();
  const json = raw.trimStart().startsWith("{")
    ? raw
    : raw.split("\n").find((line) => line.startsWith("data:"))!.slice("data:".length);
  return JSON.parse(json) as RpcReply<T>;
}

// Calls a tool through /mcp.
export async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<{ id: number; result: ToolResult }> {
  const reply = await rpc<ToolResult>("tools/call", { name, arguments: args }, id);
  return { id: reply.id, result: reply.result! };
}
