import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import type { NotesChanged } from "../notes/changes";
import { NOTE_CATEGORIES, Note, createNote } from "../notes/store";
import { unexpectedError } from "./errors";

const CreateNoteInput = z.object({
  title: z
    .string()
    .trim()
    .min(1, { error: "title can't be empty. Give the note a short title." })
    .max(120, { error: "title must be 120 characters or fewer. Shorten it and put the detail in body." })
    .describe('A short title, for example "Call back Al-Noor Traders".'),
  body: z
    .string()
    .trim()
    .min(1, { error: "body can't be empty. Put the note's text in body." })
    .max(5000, { error: "body must be 5,000 characters or fewer. Shorten it or split it into several notes." })
    .describe("The note's full text, up to 5,000 characters."),
  category: z
    .enum(NOTE_CATEGORIES, { error: `category must be one of: ${NOTE_CATEGORIES.join(", ")}. Use general if none fits.` })
    .default("general")
    .describe("What the note is about. Use general if no other category fits."),
});

export function registerCreateNote(server: McpServer, notify: NotesChanged, caller: Caller): void {
  server.registerTool(
    "create_note",
    {
      title: "Create a note",
      description:
        "Save a new note for the signed-in user, with a title, text and category, and return it with its new id. " +
        "Only this user can see their notes. " +
        "Use this when the user asks to write down, save or remember something. " +
        "Each call creates a separate note; there is no tool to edit a note.",
      inputSchema: CreateNoteInput,
      outputSchema: Note,
      // Not idempotent: calling it twice makes two notes.
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async (input) => {
      try {
        const note = await createNote(caller, input);
        // A new note is a new resource, so tell listening clients to refresh their list.
        notify.resourcesChanged();
        return {
          content: [{ type: "text", text: `Saved note "${note.title}" (id ${note.id}).` }],
          structuredContent: note,
        };
      } catch (err) {
        // Not idempotent, so check before retrying, or the note may be saved twice.
        return unexpectedError(
          "create_note",
          err,
          "The note may or may not have been saved. Check with list_notes before trying create_note again.",
        );
      }
    },
  );
}
