import { ProtocolError, ProtocolErrorCode, ResourceNotFoundError, ResourceTemplate } from "@modelcontextprotocol/server";
import type { McpServer } from "@modelcontextprotocol/server";
import type { Caller } from "../auth/caller";
import { noteMarkdown } from "../notes/markdown";
import { DamagedNoteError, NoteId, getNote, listNotesWithSize } from "../notes/store";

// resources/list returns at most this many notes, so the list stays small
// enough for a client's attach menu. The tools page through the rest.
const MAX_LISTED = 100;
const PAGE = 50;

// Each note is a resource at note://{id}. A resource is read, not called: the
// host app (or the person using it) decides which notes to attach, unlike the
// tools, which the model decides to call.
// Both callbacks only see the caller's own notes. The answers depend on who is
// asking, so they must never be shared between users: the SDK marks list and
// read results cacheScope "private" by default, and we keep that default.
export function registerNoteResources(server: McpServer, caller: Caller): void {
  server.registerResource(
    "note",
    new ResourceTemplate("note://{id}", {
      // This callback is what resources/list returns: one entry per saved note.
      list: async () => {
        const resources = [];
        let cursor: string | undefined;
        do {
          const page = await listNotesWithSize(caller, { limit: PAGE, cursor });
          for (const n of page.notes) {
            resources.push({
              uri: `note://${n.id}`,
              name: n.title,
              title: n.title,
              description: `A ${n.category} note.`,
              mimeType: "text/markdown",
              ...(n.size !== undefined ? { size: n.size } : {}),
              annotations: { lastModified: n.createdAt },
            });
          }
          cursor = page.nextCursor;
        } while (cursor && resources.length < MAX_LISTED);
        return { resources: resources.slice(0, MAX_LISTED) };
      },
    }),
    {
      title: "Note",
      description: "One saved note (title, category, created time and text) as Markdown. The id is the note's UUID.",
      mimeType: "text/markdown",
    },
    // This callback is what resources/read returns for one note://{id}.
    async (uri, { id }) => {
      // A URI is just text a client sends, so check it like any other input.
      const parsed = NoteId.safeParse(Array.isArray(id) ? id[0] : id);
      if (!parsed.success) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams, `${uri.href} is not a note URI. Use note://<id> with a note id from resources/list.`);
      }
      let note;
      try {
        note = await getNote(caller, parsed.data);
      } catch (err) {
        if (err instanceof DamagedNoteError) {
          throw new ProtocolError(ProtocolErrorCode.InternalError, `${err.message} Remove it with the delete_note tool.`);
        }
        console.error(JSON.stringify({ resource: "note", error: err instanceof Error ? err.message : String(err) }));
        throw new ProtocolError(ProtocolErrorCode.InternalError, "The notes store couldn't read this note just now. Try again in a moment.");
      }
      // The spec says a missing resource is an error (-32602), never empty contents.
      if (!note) throw new ResourceNotFoundError(uri.href, `No note exists at ${uri.href}.`);
      return { contents: [{ uri: uri.href, mimeType: "text/markdown", text: noteMarkdown(note) }] };
    },
  );
}
