import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { Note, NoteId, getNote } from "../notes/store";
import { noteNotFound, unexpectedError } from "./errors";

const GetNoteInput = z.object({ id: NoteId });

export function registerGetNote(server: McpServer, caller: Caller): void {
  server.registerTool(
    "get_note",
    {
      title: "Read a note",
      description:
        "Return one of the signed-in user's notes by its id: full text, title, category and created time. " +
        "If you don't know the id, use list_notes first.",
      inputSchema: GetNoteInput,
      outputSchema: Note,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        const note = await getNote(caller, id);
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
