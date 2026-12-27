import { describe, expect, it } from "vitest";
import { orderMigrations } from "../src/db/migrations";
import { fingerprintOf } from "../src/imports/csv";
import { oneLine, searchDay, visibleText } from "../src/inputs";
import { CONFIRMATION_STEP, needsConfirmation, REPORT_LIMITS, yearsLabel } from "../src/reports/params";
import { progressOf } from "../src/reports/status";
import { hideSecrets, safeText } from "../src/safe-log";
import { grantedScopes } from "../src/tenant/tenant";
import { truncateText } from "../src/tools/truncate";

// Unit tests for small functions that no other test file calls by name. They
// need no database and no sign-in: when one fails, the function itself is
// wrong, not the network. (The larger pieces of core logic have their own
// files: imports/csv, reports/report-steps, tenancy/names, retrieval/split.)

describe("what may reach a log", () => {
  // Short, so that only the rule each row names can hide it: the last row's
  // rule hides anything long and random, and would cover for the others.
  const short = "abc123";
  const long = short.repeat(6);
  it.each([
    ["a connection string's password", `connect postgresql://bob:${short}@db.example/x`, "db.example"],
    ["a bearer token", `Authorization: Bearer ${short}`, "Authorization"],
    ["a webhook secret", `signing with whsec_${short} failed`, "failed"],
    ["a named password", `password=${short} was refused`, "was refused"],
    ["a long random key with no name", `got ${long} back`, "back"],
  ])("hides %s and keeps the rest", (_what, text, kept) => {
    const shown = hideSecrets(text);
    expect(shown).not.toContain(short);
    expect(shown).toContain("[hidden]");
    expect(shown).toContain(kept);
  });

  it("keeps UUIDs, which are how a log line is traced", () => {
    const id = "0b9a3a52-5c0e-4d0e-9a57-2f1f0c1d2e3f";
    expect(safeText(`import ${id} failed`)).toBe(`import ${id} failed`);
  });

  it("hides email addresses and stops at 500 characters", () => {
    expect(safeText("no customer info@datadarbar.example here")).toBe("no customer [email] here");
    expect(safeText("word ".repeat(200))).toHaveLength(500);
  });
});

describe("a report's progress", () => {
  const run = (current_step: string | null, lines: number | null) =>
    ({ current_step, size: lines === null ? null : { orders: 1, lines, first_order: null, last_order: null } }) as Parameters<typeof progressOf>[0];

  it("moves forward at every step and never says 100 before the report is saved", () => {
    const lines = REPORT_LIMITS.linesPerPage * 2 + 1; // three pages
    const steps = ["check access", "measure report", "read orders page 1", "read orders page 2", "read orders page 3", "save report"];
    const percents = steps.map((s) => progressOf(run(s, lines)).percent);
    expect(percents).toEqual([...percents].sort((a, b) => a - b));
    expect(new Set(percents).size).toBeGreaterThan(4);
    expect(percents[0]).toBe(0);
    expect(percents.at(-1)).toBeLessThan(100);
  });

  it("names the page it is on, and how many there are once that is known", () => {
    expect(progressOf(run("read orders page 2", REPORT_LIMITS.linesPerPage * 2 + 1)).message).toBe("Reading orders: page 2 of 3");
    expect(progressOf(run("read orders page 2", null)).message).toBe("Reading orders: page 2");
  });

  it("says when it is waiting for the person, and copes with a run that hasn't begun", () => {
    expect(progressOf(run(CONFIRMATION_STEP, 10)).message).toContain("Waiting for you");
    expect(progressOf(run(null, null))).toEqual({ message: "Starting", percent: 0 });
  });
});

describe("which reports need a yes first", () => {
  it("only those over more than one year", () => {
    expect(needsConfirmation({ year: 2026 })).toBe(false);
    expect(needsConfirmation({ year: 2026, toYear: 2026 })).toBe(false);
    expect(needsConfirmation({ year: 2025, toYear: 2026 })).toBe(true);
    expect([yearsLabel(2026), yearsLabel(2026, 2026), yearsLabel(2024, 2026)]).toEqual(["2026", "2026", "2024 to 2026"]);
  });
});

describe("the same file imported twice", () => {
  const rows = [
    { row: 2, values: ["A-1", "2026-11-02", "x@y.example", "Desk", "1"] },
    { row: 3, values: ["A-2", "2026-11-02", "x@y.example", "Desk", "2"] },
  ];
  it("has the same fingerprint wherever its lines sit, and another when any value or the order changes", async () => {
    const print = await fingerprintOf(rows);
    expect(await fingerprintOf(rows.map((r) => ({ ...r, row: r.row + 5 })))).toBe(print);
    expect(await fingerprintOf([rows[0]!, { ...rows[1]!, values: ["A-2", "2026-11-02", "x@y.example", "Desk", "3"] }])).not.toBe(print);
    expect(await fingerprintOf([...rows].reverse())).not.toBe(print);
  });
});

describe("migration files", () => {
  const file = (name: string) => ({ name, sql: "SELECT 1" });
  it("run in number order, whatever order they are listed in", () => {
    expect(orderMigrations([file("0010_c.sql"), file("0002_b.sql"), file("0001_a.sql")]).map((m) => m.name)).toEqual(["0001_a.sql", "0002_b.sql", "0010_c.sql"]);
  });
  it("are refused when two share a number or one is misnamed", () => {
    expect(() => orderMigrations([file("0001_a.sql"), file("0001_b.sql")])).toThrow(/same number 0001/);
    expect(() => orderMigrations([file("add-table.sql")])).toThrow(/must be named/);
  });
});

describe("text and dates people type", () => {
  it("keeps a name to one visible line", () => {
    const name = oneLine(10);
    expect(name.parse("  Oak Desk ")).toBe("Oak Desk");
    for (const bad of ["", "   ", "two\nlines", "hid\u200Bden", "eleven char"]) expect(name.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });
  it("allows line breaks but nothing hidden in longer text", () => {
    expect(visibleText("line one\n\tline two")).toBe(true);
    expect(visibleText("bell\u0007")).toBe(false);
    expect(visibleText("turned\u202Earound")).toBe(false);
  });
  it("takes real days from 2000 to 2100 only", () => {
    for (const ok of ["2000-01-01", "2028-02-29", "2100-12-31"]) expect(searchDay.safeParse(ok).success, ok).toBe(true);
    for (const bad of ["1999-12-31", "2101-01-01", "2026-02-29", "02/11/2026"]) expect(searchDay.safeParse(bad).success, bad).toBe(false);
  });
  it("cuts text for the model at the limit, and leaves text that fits alone", () => {
    expect(truncateText("abcde", 5)).toBe("abcde");
    expect(truncateText("abcdef", 5)).toBe("abcd…");
  });
});

describe("the scopes in a token", () => {
  it("are split on spaces, with no empty scope from a stray one", () => {
    const claims = (scope: string) => ({ scope }) as Parameters<typeof grantedScopes>[0];
    expect(grantedScopes(claims("a:read  a:write "))).toEqual(["a:read", "a:write"]);
    expect(grantedScopes(claims(""))).toEqual([]);
  });
});
