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

const MODERN = "2026-07-28";

// One JSON-RPC request in the 2026-07-28 shape: the protocol version, method
// and (for resources, tools and tasks) URI, name or ID in headers, and the per-request _meta envelope. Only
// this revision carries the cache hints (ttlMs, cacheScope); the tests' usual
// rpc() helper speaks the older revision, which has none.
export async function modernRpc<T = Record<string, unknown>>(method: string, params: Record<string, unknown>, accessToken?: string, clientCapabilities: Record<string, unknown> = {}): Promise<RpcReply<T>> {
  const token = accessToken ?? (await testUser()).accessToken;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${token}`,
    "MCP-Protocol-Version": MODERN,
    "Mcp-Method": method,
  };
  // What the call is about, repeated in a header for routing: a resource's URI, a tool's name or a task's ID.
  const about = params.uri ?? params.name ?? params.taskId;
  if (typeof about === "string") headers["Mcp-Name"] = about;
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "skills-test", version: "1.0.0" },
    "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
  };
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { ...params, _meta } }),
  });
  const raw = await response.text();
  const json = raw.trimStart().startsWith("{") ? raw : raw.split("\n").find((line) => line.startsWith("data:"))!.slice("data:".length);
  return JSON.parse(json) as RpcReply<T>;
}

// Calls a tool that asks first, then says yes: the two-call way, for an app
// that can't show forms (these helpers declare no elicitation). If the first
// call gives no confirmation_token (a refusal, or nothing to confirm), that is the answer.
export async function callConfirmed(name: string, args: Record<string, unknown>, id = 1, accessToken?: string): Promise<{ id: number; result: ToolResult }> {
  const first = await callTool(name, args, id, accessToken);
  const token = (first.result.structuredContent?.confirmation as { confirmation_token?: string } | undefined)?.confirmation_token;
  return token ? callTool(name, { ...args, confirmation_token: token }, id + 1, accessToken) : first;
}
