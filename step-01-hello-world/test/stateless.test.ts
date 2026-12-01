import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

// Calls a tool through the real /mcp endpoint, the same way a client would.
async function callGreet(name: string, id: number): Promise<{ id: number; greeting: string }> {
  const response = await SELF.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "greet", arguments: { name } },
    }),
  });
  expect(response.status).toBe(200);

  // The handler may answer as plain JSON or as one SSE "data:" line.
  const raw = await response.text();
  const json = raw.trimStart().startsWith("{")
    ? raw
    : raw
        .split("\n")
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length);
  const message = JSON.parse(json) as {
    id: number;
    result: { structuredContent: { greeting: string } };
  };
  return { id: message.id, greeting: message.result.structuredContent.greeting };
}

describe("stateless /mcp", () => {
  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Customer ${i + 1}`);

    // Fire all 20 at once, so they overlap inside the same Worker isolate.
    const results = await Promise.all(names.map((name, i) => callGreet(name, i + 1)));

    results.forEach((result, i) => {
      // Each reply matches its own request id and carries exactly its own name,
      // so a reply that picked up another caller's name fails here.
      expect(result.id).toBe(i + 1);
      expect(result.greeting).toBe(`Hello, ${names[i]}! Welcome to Stockroom.`);
    });
  });
});
