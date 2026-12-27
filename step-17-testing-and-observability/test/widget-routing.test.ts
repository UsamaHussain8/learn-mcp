import { describe, expect, it } from "vitest";
import { rpc } from "./mcp";

// The model picks a tool, and so a widget, from the tool descriptions alone.
// These checks keep each description saying when to use it, what the user
// sees, and which sibling to use instead, so a later edit can't quietly blur
// the table, the chart and the form together.

type ListedTool = { name: string; description?: string; _meta?: { ui?: { resourceUri?: string } } };

// For each tool: phrases its description must contain (case-insensitive).
const ROUTING: Record<string, string[]> = {
  list_orders: ["specific orders", "who bought", "interactive orders table", "get_sales_summary", "start_order"],
  get_sales_summary: ["totals, trends and rankings", "biggest customers", "chart", "list_orders"],
  start_order: ["place, record, enter or start a new order", "order form", "list_orders", "create_order"],
  create_order: ["with no form", "prefer start_order", "confirmation_token"],
  answer_business_question: ["get_sales_summary", "text only"],
  generate_sales_report: ["calendar year", "progress card", "get_report_status", "get_sales_summary"],
  find_products: ["list_orders", "start_order"],
};

async function tools(): Promise<ListedTool[]> {
  return (await rpc<{ tools: ListedTool[] }>("tools/list", {})).result!.tools;
}

describe("tool descriptions route the model to the right widget", () => {
  it.each(Object.entries(ROUTING))("%s says when to use it and names its siblings", async (name, phrases) => {
    const tool = (await tools()).find((t) => t.name === name);
    const description = (tool?.description ?? "").toLowerCase();
    for (const phrase of phrases) expect(description, `${name} should mention "${phrase}"`).toContain(phrase.toLowerCase());
  });

  it("gives every widget its own tool: no two tools share a resourceUri", async () => {
    const uris = (await tools()).map((t) => t._meta?.ui?.resourceUri).filter((u): u is string => Boolean(u));
    expect(uris).toHaveLength(4);
    expect(new Set(uris).size).toBe(uris.length);
  });

  it("keeps descriptions short enough to read: under 1,000 characters each", async () => {
    for (const tool of await tools()) expect(tool.description?.length ?? 0, tool.name).toBeLessThan(1_000);
  });
});
