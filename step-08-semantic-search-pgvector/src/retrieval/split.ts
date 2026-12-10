// Splits a policy document into passages: one passage per numbered rule,
// each with the line it sits on (book lessons 19.13 and 19.16).
//
// A rule is what an answer cites, so a passage is exactly one rule. Splitting
// by size instead would cut rules in half or glue two together, and the book's
// measurement shows whole-document passages dropping "found in the top three"
// from 10 of 10 to 7 of 10, because the search then cites a document's first
// rule instead of the rule that answers.
//
// The format (see policies/):
//
//   # Discounts                      <- line 1: the title
//   Owner: Sales manager             <- any lines before the first rule
//                                    <- (blank lines are fine)
//   1. A new customer may get ...    <- each rule on ONE line, numbered
//   2. ...
//
// Line numbers count every line, the title and blank ones included, so a
// citation like "discounts.md, line 4" is the line a person finds when they
// open the file.

export type Passage = { line: number; content: string };
export type PolicyDocument = { documentId: string; file: string; title: string; passages: Passage[] };

// Limits that keep a document a list of rules, and match the CHECKs in
// db/migrations/0009 (title up to 120 characters, a passage up to 2,000).
export const MAX_DOCUMENT_CHARACTERS = 8_000;
export const MAX_RULES = 40;
const MAX_TITLE = 120;
const MAX_RULE = 2_000;

export class PolicyFormatError extends Error {}

const RULE = /^\s*(\d{1,3})[.)]\s+(\S.*)$/;
const FILE = /^([a-z0-9][a-z0-9-]{0,39})\.md$/;

export function splitPolicy(file: string, text: string): PolicyDocument {
  const name = FILE.exec(file);
  if (!name) throw new PolicyFormatError(`${file}: name policy files like discounts.md (lowercase letters, digits and dashes).`);
  if (text.length > MAX_DOCUMENT_CHARACTERS) {
    throw new PolicyFormatError(`${file} has ${text.length} characters; the limit is ${MAX_DOCUMENT_CHARACTERS}. Split it into smaller documents.`);
  }

  // \r?\n: files saved on Windows end their lines with \r\n.
  const lines = text.split(/\r?\n/);
  const title = /^#\s+(.+?)\s*$/.exec(lines[0] ?? "")?.[1];
  if (!title) throw new PolicyFormatError(`${file}: the first line must be the title, like "# Discounts".`);
  if (title.length > MAX_TITLE) throw new PolicyFormatError(`${file}: the title is longer than ${MAX_TITLE} characters.`);

  const passages: Passage[] = [];
  lines.forEach((raw, index) => {
    const line = index + 1;
    if (line === 1 || raw.trim() === "") return;
    const rule = RULE.exec(raw);
    if (rule) {
      const content = rule[2]!.trim();
      if (content.length > MAX_RULE) throw new PolicyFormatError(`${file}, line ${line}: a rule is longer than ${MAX_RULE} characters.`);
      passages.push({ line, content });
    } else if (passages.length > 0) {
      // Text after the first rule that isn't a rule would belong to no
      // passage, so the search could never find or cite it.
      throw new PolicyFormatError(`${file}, line ${line}: after the first rule, every line must be a numbered rule. Put each rule on one line.`);
    }
  });

  if (passages.length === 0) throw new PolicyFormatError(`${file} has no numbered rules ("1. ...").`);
  if (passages.length > MAX_RULES) throw new PolicyFormatError(`${file} has ${passages.length} rules; the limit is ${MAX_RULES}.`);
  return { documentId: name[1]!, file, title, passages };
}

// The text that gets embedded for a passage: the document's title, then the
// rule. "Returns: Opened items may be returned within 7 days..." carries the
// topic even when the rule itself doesn't name it. The stored content is the
// rule alone, which is what the model quotes.
export function passageText(title: string, passage: Passage): string {
  return `${title}: ${passage.content}`;
}
