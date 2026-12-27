import { safeLogFields, toolError } from "../answers/errors";

// Failures shared by the search tools.

// Workers AI didn't answer, or answered with the wrong shape. Nothing was read
// or written; the same call can simply be tried again.
export function embeddingError(tool: string, err: unknown) {
  console.error(JSON.stringify({ event: "embeddings_error", tool, ...safeLogFields(err) }));
  return toolError(`The embeddings model couldn't read the question for ${tool} just now. Try the same call again in a moment.`, "failed", "embeddings");
}

// The stored vectors came from another model, so comparing them with this
// question's would give meaningless scores. Refuse rather than guess.
export function modelMismatch(what: string, stored: string[], current: string) {
  return toolError(
    `This company's ${what} were embedded with ${stored.join(", ")}, but the server now embeds questions with ${current}, ` +
      "and embeddings from different models can't be compared. Tell the user search is unavailable until a company admin " +
      "asks for them to be embedded again (npm run embed).",
    "failed",
    "embeddings",
  );
}
