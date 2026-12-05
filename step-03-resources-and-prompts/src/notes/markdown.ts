import type { Note } from "./store";

// How a note looks when it is read as a resource. Kept in one place so the
// size shown in resources/list always matches what resources/read returns.
export function noteMarkdown(note: Note): string {
  return `# ${note.title}\n\nCategory: ${note.category}\nCreated: ${note.createdAt}\n\n${note.body}\n`;
}

// Size in bytes (UTF-8), which is what the spec's optional `size` field means.
export function noteSize(note: Note): number {
  return new TextEncoder().encode(noteMarkdown(note)).byteLength;
}
