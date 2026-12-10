import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import { type SignedIn, signUpAndConnect } from "./oauth";

export type ToolResult = {
  isError?: boolean;
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
};

export type RpcReply<T> = { id: number; result?: T; error?: { code: number; message: string; data?: unknown } };

// /mcp needs a token, so each test file signs one user in once and reuses it.
let defaultUser: Promise<SignedIn> | undefined;
export function testUser(): Promise<SignedIn> {
  defaultUser ??= signUpAndConnect();
  return defaultUser;
}
async function tokenForTests(): Promise<string> {
  return (await testUser()).accessToken;
}

// Sends one JSON-RPC request to the real /mcp endpoint, the same way a client would.
export async function rpc<T = Record<string, unknown>>(
  method: string,
  params: Record<string, unknown>,
  id = 1,
  accessToken?: string,
): Promise<RpcReply<T>> {
  const token = accessToken ?? (await tokenForTests());
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${token}`,
    },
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
export async function callTool(
  name: string,
  args: Record<string, unknown>,
  id = 1,
  accessToken?: string,
): Promise<{ id: number; result: ToolResult }> {
  const reply = await rpc<ToolResult>("tools/call", { name, arguments: args }, id, accessToken);
  return { id: reply.id, result: reply.result! };
}
