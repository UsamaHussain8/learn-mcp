import { plain } from "../text";
import { IMPORT_COLUMNS, IMPORT_LIMITS, type ImportRow } from "./messages";

// Reads an import CSV and cuts it into queue messages. Pure functions with no
// I/O, so the tests can check every edge case directly.
//
// Only the file's shape is checked here: the header, the size limits and that
// every quote is closed. Whether each row's values make a valid order line is
// the consumer's job, so one bad row is reported on its own instead of
// rejecting the whole file.

export type ParsedCsv = { ok: true; rows: ImportRow[] } | { ok: false; error: string };

// Splits CSV text into lines of fields (RFC 4180): fields are separated by
// commas, a field in double quotes may hold commas, line breaks and "" for a
// quote. Returns each record with the line number it started on.
function records(text: string): { line: number; fields: string[] }[] | { unclosedQuoteAt: number } {
  const out: { line: number; fields: string[] }[] = [];
  let fields: string[] = [];
  let field = "";
  let inQuotes = false;
  let line = 1;
  let recordLine = 1;
  let quoteLine = 1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        if (ch === "\n") line++;
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
      quoteLine = line;
    } else if (ch === ",") {
      fields.push(field);
      field = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      fields.push(field);
      out.push({ line: recordLine, fields });
      fields = [];
      field = "";
      line++;
      recordLine = line;
    } else {
      field += ch;
    }
  }
  if (inQuotes) return { unclosedQuoteAt: quoteLine };
  if (field !== "" || fields.length > 0) {
    fields.push(field);
    out.push({ line: recordLine, fields });
  }
  return out;
}

const blank = (fields: string[]) => fields.every((f) => f.trim() === "");

export function parseImportCsv(text: string): ParsedCsv {
  const header = IMPORT_COLUMNS.join(",");
  if (text.length > IMPORT_LIMITS.maxChars) {
    return {
      ok: false,
      error: `The CSV is ${text.length.toLocaleString("en-US")} characters; the limit is ${IMPORT_LIMITS.maxChars.toLocaleString("en-US")}. Split it into smaller files and import each one.`,
    };
  }
  // A byte-order mark from Excel's "CSV UTF-8" is not part of the header.
  const parsed = records(text.replace(/^\uFEFF/, ""));
  if ("unclosedQuoteAt" in parsed) {
    return { ok: false, error: `A double quote opened on line ${parsed.unclosedQuoteAt} is never closed. Close it or remove it, then try again.` };
  }
  const nonBlank = parsed.filter((r) => !blank(r.fields));
  const first = nonBlank[0];
  if (!first) return { ok: false, error: `The CSV is empty. Send the header line "${header}" and at least one order line.` };
  const got = first.fields.map((f) => f.trim().toLowerCase());
  if (got.join(",") !== header) {
    return {
      ok: false,
      error: `The first line must be exactly "${header}" (columns in this order), but it is "${plain(first.fields.join(","), 200)}". Fix the header and try again.`,
    };
  }
  const rows = nonBlank.slice(1);
  if (rows.length === 0) return { ok: false, error: "The CSV has a header but no order lines. Add at least one line under the header." };
  if (rows.length > IMPORT_LIMITS.maxRows) {
    return {
      ok: false,
      error: `The CSV has ${rows.length} order lines; the limit is ${IMPORT_LIMITS.maxRows} per import. Split it into smaller files and import each one.`,
    };
  }
  const long = rows.find((r) => r.fields.join(",").length > IMPORT_LIMITS.maxLineChars);
  if (long) {
    return { ok: false, error: `Line ${long.line} is longer than ${IMPORT_LIMITS.maxLineChars} characters. Check it for a missing line break or a stray quote.` };
  }
  return { ok: true, rows: rows.map((r) => ({ row: r.line, values: r.fields.map((f) => f.trim()) })) };
}

/** The same for two files with the same order lines, however they were saved: line endings and blank lines don't count. */
export async function fingerprintOf(rows: ImportRow[]): Promise<string> {
  const lines = new TextEncoder().encode(JSON.stringify(rows.map((r) => r.values)));
  const hash = await crypto.subtle.digest("SHA-256", lines);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export type Batches = { ok: true; batches: ImportRow[][] } | { ok: false; error: string };

// Cuts the rows into messages of at most rowsPerMessage rows, keeping every
// order's lines (the rows with the same order_ref) in the same message, so the
// consumer can save each order whole, in one transaction. Orders keep the
// order they first appear in. A row with no order_ref is an order of its own;
// the consumer will report it as failed.
export function batchByOrder(rows: ImportRow[], size: number = IMPORT_LIMITS.rowsPerMessage): Batches {
  // Keyed by the order_ref in lower case; ref keeps it as first written.
  const orders = new Map<string, { ref: string; lines: ImportRow[] }>();
  for (const r of rows) {
    const ref = (r.values[0] ?? "").trim();
    const key = ref === "" ? `row:${r.row}` : `ref:${ref.toLowerCase()}`;
    const order = orders.get(key);
    if (order) order.lines.push(r);
    else orders.set(key, { ref, lines: [r] });
  }
  const batches: ImportRow[][] = [];
  let current: ImportRow[] = [];
  for (const { ref, lines } of orders.values()) {
    if (lines.length > size) {
      return {
        ok: false,
        error: `Order "${plain(ref, 64)}" has ${lines.length} lines; one order can have at most ${size}. Split it into two orders with different order_ref values.`,
      };
    }
    if (current.length + lines.length > size) {
      batches.push(current);
      current = [];
    }
    current.push(...lines);
  }
  if (current.length > 0) batches.push(current);
  return { ok: true, batches };
}
