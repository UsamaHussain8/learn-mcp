import { env } from "cloudflare:workers";
import { z } from "zod";
import { noteSize } from "./markdown";

// The only file that talks to KV. Tools call these helpers, so the key layout
// lives in one place. Every key starts with the owner's company and user:
//   org:<orgId>:user:<userId>:note:<noteId>
// so one user's notes can never be read, listed or deleted through another's.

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

// Whose notes these are. Always the verified caller's company and user (see
// src/auth/caller.ts), never IDs from a tool argument.
export type NoteOwner = { orgId: string; userId: string };

// Better Auth's IDs never contain ":", but check anyway: an ID with ":" could
// make one owner's prefix line up with another's keys.
const SAFE_ID = /^[A-Za-z0-9_-]+$/;

function prefixFor(owner: NoteOwner): string {
  if (!SAFE_ID.test(owner.orgId) || !SAFE_ID.test(owner.userId)) {
    throw new Error("Refusing to build a notes key from an unexpected company or user ID");
  }
  return `org:${owner.orgId}:user:${owner.userId}:note:`;
}

const keyFor = (owner: NoteOwner, id: string) => `${prefixFor(owner)}${id}`;

export async function createNote(owner: NoteOwner, input: Pick<Note, "title" | "body" | "category">): Promise<Note> {
  const note: Note = { id: crypto.randomUUID(), createdAt: new Date().toISOString(), ...input };
  const metadata: NoteMetadata = {
    title: note.title,
    category: note.category,
    createdAt: note.createdAt,
    size: noteSize(note),
  };
  await env.NOTES.put(keyFor(owner, note.id), JSON.stringify(note), { metadata });
  return note;
}

// Thrown when a stored value isn't a valid note, so tools can say so plainly.
export class DamagedNoteError extends Error {}

// Another user's note ID gives null here, exactly like a note that doesn't
// exist, so a caller can't even tell whether someone else's note is there.
export async function getNote(owner: NoteOwner, id: string): Promise<Note | null> {
  const raw = await env.NOTES.get(keyFor(owner, id), "text");
  if (raw === null) return null;
  // Check what we read back, so a damaged value is reported, not passed on.
  try {
    return Note.parse(JSON.parse(raw));
  } catch {
    throw new DamagedNoteError(`Stored note ${id} is not a valid note.`);
  }
}

export async function deleteNote(owner: NoteOwner, id: string): Promise<boolean> {
  // KV delete succeeds even for a missing key, so check first to report "not found".
  if ((await env.NOTES.get(keyFor(owner, id))) === null) return false;
  await env.NOTES.delete(keyFor(owner, id));
  return true;
}

export async function listNotes(
  owner: NoteOwner,
  options: { limit: number; cursor?: string },
): Promise<{ notes: NoteSummary[]; nextCursor?: string }> {
  const page = await listNotesWithSize(owner, options);
  // The tools' output schema has no size, so leave it out here.
  const notes = page.notes.map(({ size: _size, ...summary }) => summary);
  return { notes, nextCursor: page.nextCursor };
}

// The same page of summaries, plus each note's size when it is known.
// KV lists only keys under this owner's prefix, so other users' notes are
// never even read.
export async function listNotesWithSize(
  owner: NoteOwner,
  options: { limit: number; cursor?: string },
): Promise<{ notes: (NoteSummary & { size?: number })[]; nextCursor?: string }> {
  const prefix = prefixFor(owner);
  const page = await env.NOTES.list<NoteMetadata>({ prefix, limit: options.limit, cursor: options.cursor });
  const notes = page.keys
    .filter((k) => k.metadata !== undefined)
    .map((k) => ({ id: k.name.slice(prefix.length), ...k.metadata! }));
  return { notes, nextCursor: page.list_complete ? undefined : page.cursor };
}
