import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createNote } from "../notes/store";

// ⚠️ A DELIBERATELY BAD version of create_note, kept only for comparison
// (see TOOL-DESIGN.md). It is NOT registered in src/server.ts, so the deployed
// server never offers it. Every choice below is a mistake on purpose.

// Mistake: one loose field. The model has to guess what "data" should hold,
// and z.unknown() accepts anything, so nothing is checked before the call runs.
const SaveInput = z.object({ data: z.unknown() });

export function registerCreateNoteBad(server: McpServer): void {
  server.registerTool(
    // Mistake: a vague name. "save" could mean a note, a file, settings or an order.
    "save",
    // Mistake: no title, no description, no output schema and no annotations,
    // so hosts must assume it might delete things and ask the user every time.
    { inputSchema: SaveInput },
    async ({ data }) => {
      // Mistake: whatever arrives is turned into a string and stored with made-up
      // defaults, so a wrong call still "succeeds" and nobody notices.
      const text = typeof data === "string" ? data : JSON.stringify(data);
      const note = await createNote({ title: "Untitled", body: text, category: "general" });
      // Mistake: a bare "ok" with no id, so the model can't refer to the note later.
      void note;
      return { content: [{ type: "text", text: "ok" }] };
    },
  );
}
