import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import type { Caller } from "../src/auth/caller";
import type { NotesChanged } from "../src/notes/changes";
import { createServer } from "../src/server";
import { callTool, rpc } from "./mcp";

type Listed = { resources: { uri: string; name: string; size?: number; mimeType?: string }[] };
type Read = { contents: { uri: string; mimeType?: string; text: string }[] };

describe("notes as resources", () => {
  it("lists the note://{id} template", async () => {
    const reply = await rpc<{ resourceTemplates: { uriTemplate: string }[] }>("resources/templates/list", {});
    expect(reply.result!.resourceTemplates.map((t) => t.uriTemplate)).toContain("note://{id}");
  });

  it("creates a note, lists it as a resource and reads it back", async () => {
    const created = await callTool("create_note", { title: "Supplier price rise", body: "Rice up 8% from January.", category: "supplier" });
    const id = created.result.structuredContent?.id as string;
    const uri = `note://${id}`;

    const listed = await rpc<Listed>("resources/list", {});
    const entry = listed.result!.resources.find((r) => r.uri === uri);
    expect(entry?.name).toBe("Supplier price rise");
    expect(entry?.mimeType).toBe("text/markdown");

    const read = await rpc<Read>("resources/read", { uri });
    const text = read.result!.contents[0]!.text;
    expect(text).toContain("# Supplier price rise");
    expect(text).toContain("Rice up 8% from January.");
    // The size in the list is the byte size of exactly what a read returns.
    expect(entry?.size).toBe(new TextEncoder().encode(text).byteLength);

    await callTool("delete_note", { id });
    const after = await rpc<Listed>("resources/list", {});
    expect(after.result!.resources.map((r) => r.uri)).not.toContain(uri);
  });

  it("answers -32602 for a note that doesn't exist, never empty contents", async () => {
    const uri = `note://${crypto.randomUUID()}`;
    const reply = await rpc("resources/read", { uri });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
  });

  it("answers -32602 for a URI that isn't a note id", async () => {
    const reply = await rpc("resources/read", { uri: "note://not-a-uuid" });
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("resources/list");
  });
});

// A listen stream and a tool call are two separate requests. Inside this test
// runner both run in one request context, and Workers forbids one request
// touching another's stream, so the stream itself is checked by hand with
// the two curl requests in requests/. Here we check the wiring: a create or delete
// through /mcp calls resourcesChanged, and a failed delete doesn't.
// This test builds the server directly, without /mcp's sign-in, so it passes
// a made-up caller.
const TEST_CALLER: Caller = { userId: "user-1", orgId: "org-1", role: "admin", clientId: "test-client" };

function handlerWithSpy() {
  const calls: string[] = [];
  const spy: NotesChanged = { resourcesChanged: () => void calls.push("resourcesChanged") };
  const handler = createMcpHandler(() => createServer(spy, TEST_CALLER));
  const call = async (name: string, args: Record<string, unknown>) => {
    const response = await handler.fetch(
      new Request("https://example.com/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
    );
    const raw = await response.text();
    const json = raw.trimStart().startsWith("{") ? raw : raw.split("\n").find((l) => l.startsWith("data:"))!.slice(5);
    return JSON.parse(json) as { result: { isError?: boolean; structuredContent?: { id?: string } } };
  };
  return { calls, call };
}

describe("list-changed notification", () => {
  it("is published when a note is created or deleted", async () => {
    const { calls, call } = handlerWithSpy();
    const created = await call("create_note", { title: "Weekly stock check", body: "Count the rice bags." });
    expect(calls).toEqual(["resourcesChanged"]);

    await call("delete_note", { id: created.result.structuredContent!.id });
    expect(calls).toEqual(["resourcesChanged", "resourcesChanged"]);
  });

  it("is not published when nothing changed", async () => {
    const { calls, call } = handlerWithSpy();
    const missing = await call("delete_note", { id: crypto.randomUUID() });
    expect(missing.result.isError).toBe(true);
    await call("list_notes", {});
    expect(calls).toEqual([]);
  });
});
