import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import type { NotesChanged } from "../notes/changes";
import { NoteId, deleteNote } from "../notes/store";
import { noteNotFound, unexpectedError } from "./errors";

const DeleteNoteInput = z.object({ id: NoteId });

const DeleteNoteOutput = z.object({
  id: z.string().describe("The id of the note that was deleted."),
  deleted: z.literal(true).describe("Always true: a missing note returns an error instead."),
});

export function registerDeleteNote(server: McpServer, notify: NotesChanged, caller: Caller): void {
  server.registerTool(
    "delete_note",
    {
      title: "Delete a note",
      description:
        "Permanently delete one of the signed-in user's notes by its id. This cannot be undone. " +
        "Use this only when the user asks to delete or remove a specific note; use list_notes to find its id.",
      inputSchema: DeleteNoteInput,
      outputSchema: DeleteNoteOutput,
      // Destructive, so hosts ask the user first. Idempotent: deleting twice leaves the same result.
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ id }) => {
      try {
        if (!(await deleteNote(caller, id))) return noteNotFound(id, ", so nothing was deleted");
        // The note's resource is gone, so tell listening clients to refresh their list.
        notify.resourcesChanged();
        return {
          content: [{ type: "text", text: `Deleted note ${id}.` }],
          structuredContent: { id, deleted: true as const },
        };
      } catch (err) {
        // Safe to retry: deleting is idempotent.
        return unexpectedError("delete_note", err, "Nothing may have been deleted; it is safe to try the same call again.");
      }
    },
  );
}
