import { APIError } from "better-auth/api";
import { hasHiddenCharacters, SINGLE_LINE } from "../text";

/** The longest name a person or a company may choose. */
const MAX_NAME = 100;

// Anyone can sign up and choose their own name, and an admin's assistant later
// reads it (list_company_members). The sign-up page limits its length, but a
// page is only a suggestion: this check runs on the server, for sign-up and for
// every later change.
export function checkName(name: unknown): void {
  if (name === undefined || name === null || name === "") return;
  if (typeof name !== "string" || name.length > MAX_NAME || !SINGLE_LINE.test(name) || hasHiddenCharacters(name)) {
    throw new APIError("BAD_REQUEST", { message: `A name must be one line of at most ${MAX_NAME} characters, with no invisible ones.` });
  }
}
