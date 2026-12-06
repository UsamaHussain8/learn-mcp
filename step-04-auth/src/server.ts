import { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "./auth/caller";
import type { NotesChanged } from "./notes/changes";
import { registerSummarizeNotes } from "./prompts/summarize-notes";
import { registerNoteResources } from "./resources/notes";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListCompanyMembers } from "./tools/list-company-members";
import { registerListNotes } from "./tools/list-notes";

// The factory: createMcpHandler calls this once per request, so every request
// gets a brand-new McpServer. One Worker isolate serves many requests at once,
// so nothing about a request may live in module scope. The notes themselves
// live in Workers KV (src/notes/store.ts), never in the Worker's memory.
// `notify` comes from the handler, which outlives each request (see index.ts).
// `caller` is who is calling: their user ID, the company they connected with
// and their current role, all from the verified token and D1 (src/auth/caller.ts).
// Tools that need it receive it from here, never from their own arguments.
export function createServer(notify: NotesChanged, caller: Caller): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-04",
    version: "0.1.0",
  });

  // Tools: the model decides when to call these.
  // Every notes tool works on the caller's own notes only.
  registerListNotes(server, caller);
  registerGetNote(server, caller);
  registerCreateNote(server, notify, caller);
  registerDeleteNote(server, notify, caller);
  // Admin-only: checks the caller's current role itself.
  registerListCompanyMembers(server, caller);

  // Resources: the host app or the user decides which notes to attach.
  registerNoteResources(server, caller);

  // Prompts: the person picks these, usually from a slash menu.
  registerSummarizeNotes(server);

  return server;
}
