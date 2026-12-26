import { describe, expect, it } from "vitest";
import { batchByOrder, parseImportCsv } from "../../src/imports/csv";
import { IMPORT_LIMITS } from "../../src/imports/messages";

// The import CSV's shape checks and how its rows are cut into queue messages
// (step 12). Pure functions: no database, no queue.

const HEADER = "order_ref,order_date,customer,product,quantity";
const line = (ref: string, n = 1) => `${ref},2026-12-01,info@datadarbar.example,Oak Office Desk,${n}`;

describe("parseImportCsv", () => {
  it("reads rows with their spreadsheet line numbers, ignoring blank lines, a BOM and CRLF", () => {
    const parsed = parseImportCsv(`\uFEFF${HEADER}\r\n${line("A1")}\r\n\r\n${line("A2", 3)}\r\n`);
    expect(parsed).toEqual({
      ok: true,
      rows: [
        { row: 2, values: ["A1", "2026-12-01", "info@datadarbar.example", "Oak Office Desk", "1"] },
        { row: 4, values: ["A2", "2026-12-01", "info@datadarbar.example", "Oak Office Desk", "3"] },
      ],
    });
  });

  it("accepts the header in any case and with spaces around names", () => {
    expect(parseImportCsv(`Order_Ref, ORDER_DATE ,customer,product,quantity\n${line("A1")}`).ok).toBe(true);
  });

  it("keeps commas, quotes and line breaks inside quoted fields", () => {
    const parsed = parseImportCsv(`${HEADER}\nA1,2026-12-01,"Khan, Sons & ""Co""","Desk\nlarge",2\n${line("A2")}`);
    expect(parsed.ok && parsed.rows[0]!.values).toEqual(["A1", "2026-12-01", 'Khan, Sons & "Co"', "Desk\nlarge", "2"]);
    expect(parsed.ok && parsed.rows[1]!.row).toBe(4); // the quoted line break moved the next row down a line
  });

  it("keeps a row with the wrong number of columns for the consumer to report", () => {
    const parsed = parseImportCsv(`${HEADER}\nA1,2026-12-01,someone\n`);
    expect(parsed.ok && parsed.rows[0]!.values).toEqual(["A1", "2026-12-01", "someone"]);
  });

  it.each([
    ["an empty file", "", "is empty"],
    ["a missing header", `${line("A1")}\n`, "first line must be exactly"],
    ["columns in the wrong order", `order_date,order_ref,customer,product,quantity\n${line("A1")}`, "first line must be exactly"],
    ["a header with no rows", `${HEADER}\n\n`, "no order lines"],
    ["an unclosed quote", `${HEADER}\nA1,"2026-12-01,x,y,1\n`, "never closed"],
  ])("refuses %s with a message that says how to fix it", (_name, csv, message) => {
    const parsed = parseImportCsv(csv);
    expect(parsed.ok).toBe(false);
    expect(!parsed.ok && parsed.error).toContain(message);
  });

  it("refuses more rows, characters or a longer line than the limits", () => {
    const tooMany = [HEADER, ...Array.from({ length: IMPORT_LIMITS.maxRows + 1 }, (_, i) => line(`R${i}`))].join("\n");
    expect(parseImportCsv(tooMany)).toMatchObject({ ok: false, error: expect.stringContaining(`limit is ${IMPORT_LIMITS.maxRows}`) });
    expect(parseImportCsv(`${HEADER}\n${"x".repeat(IMPORT_LIMITS.maxChars)}`)).toMatchObject({ ok: false, error: expect.stringContaining("characters") });
    expect(parseImportCsv(`${HEADER}\nA1,2026-12-01,${"y".repeat(IMPORT_LIMITS.maxLineChars)},Desk,1`)).toMatchObject({
      ok: false,
      error: expect.stringContaining("Line 2"),
    });
  });

  it("accepts exactly the row limit", () => {
    const max = [HEADER, ...Array.from({ length: IMPORT_LIMITS.maxRows }, (_, i) => line(`R${i}`))].join("\n");
    expect(parseImportCsv(max).ok).toBe(true);
  });
});

describe("batchByOrder", () => {
  const rows = (refs: string[]) => refs.map((ref, i) => ({ row: i + 2, values: [ref, "2026-12-01", "c", "p", "1"] }));

  it("cuts rows into messages of at most 50", () => {
    const result = batchByOrder(rows(Array.from({ length: 120 }, (_, i) => `O${i}`)));
    expect(result.ok && result.batches.map((b) => b.length)).toEqual([50, 50, 20]);
  });

  it("never splits one order's lines across two messages", () => {
    // 45 single-line orders, then an order of 10 lines: it can't fit in the
    // first message's last 5 places, so it starts the second.
    const refs = [...Array.from({ length: 45 }, (_, i) => `S${i}`), ...Array(10).fill("BIG")];
    const result = batchByOrder(rows(refs));
    expect(result.ok && result.batches.map((b) => b.length)).toEqual([45, 10]);
    expect(result.ok && result.batches[1]!.every((r) => r.values[0] === "BIG")).toBe(true);
  });

  it("groups lines of the same order wherever they are in the file, ignoring case", () => {
    const result = batchByOrder(rows(["A", "B", "a", "C"]));
    expect(result.ok && result.batches[0]!.map((r) => r.row)).toEqual([2, 4, 3, 5]);
  });

  it("treats each row with no order_ref as its own order", () => {
    const result = batchByOrder(rows(["", "", "A"]));
    expect(result.ok && result.batches[0]!.length).toBe(3);
  });

  it("refuses an order with more than 50 lines", () => {
    const result = batchByOrder(rows(Array(51).fill("HUGE")));
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('"HUGE" has 51 lines') });
  });
});
