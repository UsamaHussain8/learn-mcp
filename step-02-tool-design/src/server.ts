import { McpServer } from "@modelcontextprotocol/server";
import { registerCreateNote } from "./tools/create-note";
import { registerDeleteNote } from "./tools/delete-note";
import { registerGetNote } from "./tools/get-note";
import { registerListNotes } from "./tools/list-notes";

// The factory: createMcpHandler calls this once per request, so every request
// gets a brand-new McpServer. One Worker isolate serves many requests at once,
// so nothing about a request may live in module scope. The notes themselves
// live in Workers KV (src/notes/store.ts), never in the Worker's memory.
export function createServer(): McpServer {
  const server = new McpServer({
    name: "learn-mcp-step-02",
    version: "0.1.0",
  });

  registerListNotes(server);
  registerGetNote(server);
  registerCreateNote(server);
  registerDeleteNote(server);

  return server;
}
