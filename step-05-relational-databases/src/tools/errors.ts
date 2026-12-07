// Every failure a tool reports goes through here, so the model always gets
// isError: true with a sentence that says what went wrong and what to do next,
// instead of an exception that ends the call with an opaque protocol error.

export function toolError(text: string) {
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

// For a database call that failed: Neon unreachable, a compute waking up, a
// dropped connection. The real error goes to the Worker's logs, not to the model.
export function databaseError(tool: string, err: unknown) {
  console.error(JSON.stringify({ tool, error: err instanceof Error ? err.message : String(err) }));
  return toolError(`The sales database couldn't answer ${tool} just now. Try the same call again in a moment.`);
}
