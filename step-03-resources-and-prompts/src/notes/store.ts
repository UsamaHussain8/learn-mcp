import { env } from "cloudflare:workers";
import { z } from "zod";
import { noteSize } from "./markdown";

// The only file that talks to KV. Tools call these helpers, so the key layout
// lives in one place (step 4 will add the user to every key here).

export const NOTE_CATEGORIES = ["customer", "supplier", "order", "product", "general"] as const;

// Custom messages: the SDK returns them to the model, so each says how to fix the call.
export const NoteId = z
  .uuid({ error: "id must be a note id (a UUID) exactly as list_notes or create_note returned it." })
  .describe("The note's id, as returned by create_note or list_notes.");

export const Note = z.object({
  id: z.string().describe("The note's id."),
  title: z.string().describe("The note's short title."),
  body: z.string().describe("The full text of the note."),
  category: z.enum(NOTE_CATEGORIES).describe("What the note is about."),
  createdAt: z.string().describe("When the note was created, as an ISO 8601 UTC timestamp."),
});
export type Note = z.infer<typeof Note>;

export const NoteSummary = Note.omit({ body: true });
export type NoteSummary = z.infer<typeof NoteSummary>;

// KV metadata (max 1 KB) carries the summary, so list_notes and resources/list
// need one KV list call instead of one read per note. `size` is the byte size of
// the note as a resource; notes saved before step 3 don't have it.
type NoteMetadata = Omit<NoteSummary, "id"> & { size?: number };

const PREFIX = "note:";
const key = (id: string) => `${PREFIX}${id}`;

export async function createNote(input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
  const metadata: NoteMetadata = {
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
    size: noteSize(note),
  };
  await env.NOTES.put(key(note.id), JSON.stringify(note), { metadata });
  return note;
}

// Thrown when a stored value isn't a valid note, so tools can say so plainly.
export class DamagedNoteError extends Error {}

export async function getNote(id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(key(id), "text");
  if (raw === null) return null;
  // Check what we read back, so a damaged value is reported, not passed on.
  try {
    return Note.parse(JSON.parse(raw));
  } catch {
    throw new DamagedNoteError(`Stored note ${id} is not a valid note.`);
  }
}

export async function deleteNote(id: string): Promise<boolean> {
  // KV delete succeeds even for a missing key, so check first to report "not found".
  if ((await env.NOTES.get(key(id))) === null) return false;
  await env.NOTES.delete(key(id));
  return true;
}

export async function listNotes(options: {
  limit: number;
  cursor?: string;
}): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await listNotesWithSize(options);
  // The tools' output schema has no size, so leave it out here.
  const notes = page.notes.map(({ size: _size, ...summary }) => summary);
  return { notes, nextCursor: page.nextCursor };
}

// The same page of summaries, plus each note's size when it is known.
export async function listNotesWithSize(options: {
  limit: number;
  cursor?: string;
}): Promise<{ notes: (NoteSummary & { size?: number })[]; nextCursor?: string }> {
  const page = await env.NOTES.list<NoteMetadata>({ prefix: PREFIX, limit: options.limit, cursor: options.cursor });
  const notes = page.keys
    .filter((k) => k.metadata !== undefined)
    .map((k) => ({ id: k.name.slice(PREFIX.length), ...k.metadata! }));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}
