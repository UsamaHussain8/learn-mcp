import { describe, expect, it } from "vitest";
import { rpc, testUser } from "./mcp";

// Tool schemas must work in every client, not only Claude. ChatGPT checks
// them with Python's regex engine, which can't read Unicode property escapes
// such as \p{Cc} or \p{L}; one of them anywhere makes ChatGPT drop the whole
// tool list. Write character ranges out instead (src/playbook/playbook.ts).

describe("tool schemas", () => {
  it("use no Unicode property escapes (\\p{...} or \\P{...}) in any pattern", async () => {
    const user = await testUser();
    const reply = await rpc<{ tools: { name: string; inputSchema?: unknown; outputSchema?: unknown }[] }>("tools/list", {}, 1, user.accessToken);
    const tools = reply.result!.tools;
    expect(tools.length).toBeGreaterThan(0);
    const offenders = tools
      .filter((t) => /\\[pP]\{/.test(JSON.stringify([t.inputSchema, t.outputSchema])))
      .map((t) => t.name);
    expect(offenders).toEqual([]);
  });
});
