import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { callTool, testUser } from "./mcp";

describe("notes tools", () => {
  it("creates, lists, reads and deletes a note through KV", async () => {
    const created = await callTool("create_note", { title: "Call Al-Noor", body: "Ask about the March order.", category: "customer" });
    const id = created.result.structuredContent?.id as string;
    expect(created.result.isError).toBeFalsy();

    const listed = await callTool("list_notes", { category: "customer" });
    const notes = listed.result.structuredContent?.notes as { id: string }[];
    expect(notes.map((n) => n.id)).toContain(id);

    const read = await callTool("get_note", { id });
    expect(read.result.structuredContent?.body).toBe("Ask about the March order.");

    const deleted = await callTool("delete_note", { id });
    expect(deleted.result.structuredContent).toEqual({ id, deleted: true });

    const gone = await callTool("get_note", { id });
    expect(gone.result.isError).toBe(true);
  });

  it("returns a recoverable error for an unknown id", async () => {
    const reply = await callTool("delete_note", { id: crypto.randomUUID() });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toContain("list_notes");
  });

  it("explains how to fix input that breaks the schema", async () => {
    const reply = await callTool("create_note", { title: "", body: "x", category: "gossip" });
    expect(reply.result.isError).toBe(true);
    const text = reply.result.content[0]!.text;
    expect(text).toContain("title can't be empty");
    expect(text).toContain("category must be one of");
  });

  it("explains a malformed id instead of throwing", async () => {
    const reply = await callTool("get_note", { id: "note-1" });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toContain("as list_notes or create_note returned it");
  });

  it("reports a damaged note as a recoverable error", async () => {
    const id = crypto.randomUUID();
    const { claims } = await testUser();
    await env.NOTES.put(`org:${claims.org_id}:user:${claims.sub}:note:${id}`, "not json");
    const reply = await callTool("get_note", { id });
    expect(reply.result.isError).toBe(true);
    expect(reply.result.content[0]!.text).toContain("delete_note");
  });
});
