import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Caller } from "../auth/caller";
import { NOTE_CATEGORIES, NoteSummary, listNotes } from "../notes/store";
import { toolError, unexpectedError } from "./errors";

const ListNotesInput = z.object({
  category: z
    .enum(NOTE_CATEGORIES, { error: `category must be one of: ${NOTE_CATEGORIES.join(", ")}, or left out.` })
    .optional()
    .describe("Only return notes in this category. Leave it out to list every category."),
  limit: z
    .number()
    .int()
    .min(1, { error: "limit must be at least 1." })
    .max(50, { error: "limit can be at most 50. Use nextCursor to get more notes." })
    .default(20)
    .describe("How many notes to look at in this page, 1 to 50. Defaults to 20."),
  cursor: z
    .string()
    .min(1)
    .max(1024)
    .optional()
    .describe("The nextCursor from a previous list_notes call, to get the next page."),
});

const ListNotesOutput = z.object({
  notes: z.array(NoteSummary).describe("Note summaries: id, title, category and createdAt, but no body."),
  nextCursor: z.string().optional().describe("Pass this as cursor to get the next page. Missing on the last page."),
});

export function registerListNotes(server: McpServer, caller: Caller): void {
  server.registerTool(
    "list_notes",
    {
      title: "List notes",
      description:
        "List the signed-in user's saved notes as summaries (id, title, category, created time), without their text. " +
        "Use this to browse notes or to find a note's id. To read one note's full text, use get_note.",
      inputSchema: ListNotesInput,
      outputSchema: ListNotesOutput,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ category, limit, cursor }) => {
      let page: Awaited<ReturnType<typeof listNotes>>;
      try {
        page = await listNotes(caller, { limit, cursor });
      } catch (err) {
        // A stale or made-up cursor is the likeliest cause when one was given.
        if (cursor) {
          return toolError("That cursor isn't valid any more. Call list_notes without cursor to start from the first page.");
        }
        return unexpectedError("list_notes", err, "Try the same call again in a moment.");
      }
      // The category filter runs on this page only, so a page can be shorter than limit.
      const notes = category ? page.notes.filter((n) => n.category === category) : page.notes;
      const output = { notes, ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}) };

      const lines = notes.map((n) => `- ${n.title} [${n.category}] (id ${n.id})`);
      const more = page.nextCursor ? "\nMore notes exist: call list_notes again with the nextCursor." : "";
      const text = notes.length === 0 ? `No notes found.${more}` : `${notes.length} note(s):\n${lines.join("\n")}${more}`;
      return { content: [{ type: "text", text }], structuredContent: output };
    },
  );
}
