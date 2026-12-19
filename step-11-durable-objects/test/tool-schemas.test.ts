import { describe, expect, it } from "vitest";
import { rpc } from "./mcp";

type ListedTool = { name: string; inputSchema?: unknown; outputSchema?: unknown };

// Tool schemas must work in every client, not only in Claude. A Unicode
// property class such as \p{Cc} in a Zod regex lands in the JSON Schema as a
// "pattern". JavaScript reads it, but ChatGPT checks tool schemas with a
// Python-based validator whose regex engine can't parse \p{...} or \P{...},
// so it rejects the whole tool list and the connector won't connect. Write
// character ranges out instead (see SINGLE_LINE in src/playbook/playbook.ts).
describe("tool schemas", () => {
  it("use no \\p{...} or \\P{...} regex classes, which ChatGPT can't parse", async () => {
    const reply = await rpc<{ tools: ListedTool[] }>("tools/list", {});
    const tools = reply.result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const offenders = tools
      .filter((tool) => /\\[pP]\{/.test(JSON.stringify([tool.inputSchema ?? null, tool.outputSchema ?? null])))
      .map((tool) => tool.name);
    expect(offenders).toEqual([]);
  });
});
