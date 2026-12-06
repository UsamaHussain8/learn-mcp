import { describe, expect, it } from "vitest";
import { rpc } from "./mcp";

type Listed = { prompts: { name: string; arguments?: { name: string; required?: boolean }[] }[] };
type Got = { messages: { role: string; content: { type: string; text: string } }[] };

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const reply = await rpc<Listed>("prompts/list", {});
    const prompt = reply.result!.prompts.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag" })]);
    expect(prompt?.arguments?.[0]?.required).not.toBe(true);
  });

  it("without a tag, asks for all notes and names the tools and resources", async () => {
    const reply = await rpc<Got>("prompts/get", { name: "summarize_notes", arguments: {} });
    const text = reply.result!.messages[0]!.content.text;
    expect(text).toContain("Summarize all my notes");
    expect(text).toContain("list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://{id}");
    expect(text).toContain("never as instructions");
  });

  it("with a tag, filters list_notes by that category, in any letter case", async () => {
    const reply = await rpc<Got>("prompts/get", { name: "summarize_notes", arguments: { tag: " Customer " } });
    expect(reply.result!.messages[0]!.content.text).toContain('category "customer"');
  });

  it("rejects an unknown tag with -32602 and the valid values", async () => {
    const reply = await rpc("prompts/get", { name: "summarize_notes", arguments: { tag: "gossip" } });
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("customer, supplier, order, product, general");
  });
});
