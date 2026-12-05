import { McpServer } from "@modelcontextprotocol/server";
import type { NotesChanged } from "./notes/changes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory: createMcpHandler calls this once per request, so every request
// gets a brand-new McpServer. One Worker isolate serves many requests at once,
// so nothing about a request may live in module scope. The notes themselves
// live in Workers KV (src/notes/store.ts), never in the Worker's memory.
// `notify` comes from the handler, which outlives each request (see index.ts).
export function createServer(notify: NotesChanged): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-03",
    version: "0.1.0",
  });

  // Tools: the model decides when to call these.
  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server, notify);
  registerDeleteNote(server, notify);

  // Resources: the host app or the user decides which notes to attach.
  registerNoteResources(server);

  // Prompts: the person picks these, usually from a slash menu.
  registerSummarizeNotes(server);

  return server;
}
