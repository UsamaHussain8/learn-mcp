import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { Note, NoteId, getNote } from "../notes/store";
import { noteNotFound, unexpectedError } from "./errors";

const GetNoteInput = z.object({ id: NoteId });

export function registerGetNote(server: McpServer): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Return one note's full text, title, category and created time, by its id. " +
        "If you don't know the id, use list_notes first.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const note = await getNote(id);
        if (!note) return noteNotFound(id);
        return {
          content: [{ type: "text", text: `${note.title} [${note.category}]\n\n${note.body}` }],
          structuredContent: note,
        };
      } catch (err) {
        return unexpectedError("get_note", err, "Try the same call again in a moment.");
      }
    },
  );
}
