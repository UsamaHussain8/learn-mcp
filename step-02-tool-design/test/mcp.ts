import { SELF } from "cloudflare:test";
import { expect } from "vitest";

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

// Calls a tool through the real /mcp endpoint, the same way a client would.
export async function callTool(name: string, args: Record<string, unknown>, id = 1): Promise<{ id: number; result: ToolResult }> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }),
  });
  expect(response.status).toBe(200);

  // The handler may answer as plain JSON or as one SSE "data:" line.
  const raw = await response.text();
  const json = raw.trimStart().startsWith("{")
    ? raw
    : raw.split("\n").find((line) => line.startsWith("data:"))!.slice("data:".length);
  return JSON.parse(json) as { id: number; result: ToolResult };
}
