import { z } from "zod";
import { hasHiddenCharacters, SINGLE_LINE } from "./text";

// The checks that several tools' input schemas share (step 16). The SDK runs a
// tool's schema on the server before the tool starts, whatever the client sent,
// so these are the server's own checks and not only advice to the model.
// Every tool input is a strict object as well: a field we don't know (a
// company, a user, a price) is refused, never quietly dropped.

const HIDDEN_MESSAGE = "This text contains invisible characters. Type it again instead of pasting it.";

/** A name, a search or a question: one line of text that a person can see all of. */
export const oneLine = (max: number, min = 1) =>
  z
    .string()
    .trim()
    .min(min)
    .max(max)
    .regex(SINGLE_LINE, "This must be one line, with no line breaks, tabs or other control characters.")
    .refine((v) => !hasHiddenCharacters(v), HIDDEN_MESSAGE);

/** For a text that may have several lines: line breaks and tabs, but no other control or invisible characters. */
export const visibleText = (v: string): boolean => !hasHiddenCharacters(v) && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/.test(v);
export const VISIBLE_TEXT_MESSAGE = HIDDEN_MESSAGE;

/** A day to search from or to. The database keeps orders from 2000 on. */
export const searchDay = z.iso
  .date()
  .refine((v) => v >= "2000-01-01" && v <= "2100-12-31", "This date must be between 2000-01-01 and 2100-12-31.");
