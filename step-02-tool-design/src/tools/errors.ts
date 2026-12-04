import { DamagedNoteError } from "../notes/store";

// Every failure a tool reports goes through here, so the model always gets
// isError: true with a sentence that says what went wrong and what to do next,
// instead of an exception that ends the call with an opaque protocol error.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

export function noteNotFound(id: string, action = "") {
  return toolError(`No note has id ${id}${action}. Use list_notes to find valid ids.`);
}

// For anything a tool didn't expect, usually KV being briefly unavailable.
// The real error goes to the Worker's logs, not to the model.
export function unexpectedError(tool: string, err: unknown, retryHint: string) {
  if (err instanceof DamagedNoteError) {
    return toolError(`${err.message} It can't be read; you can remove it with delete_note.`);
  }
  console.error(JSON.stringify({ tool, error: err instanceof Error ? err.message : String(err) }));
  return toolError(`The notes store couldn't complete ${tool} just now. ${retryHint}`);
}
