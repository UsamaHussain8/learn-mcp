import { describe, expect, it } from "vitest";
import { splitPolicy } from "../../src/retrieval/split";
import { POLICY_SETS } from "./policy-files";

// The sample policies in policies/ must parse, and the two sets must give
// different answers to the same question, or the cross-company checks in
// this step prove nothing.
describe("the sample policy sets", () => {
  it.each(Object.entries(POLICY_SETS))("set %s parses into the same three documents", (_set, files) => {
    const docs = Object.entries(files).map(([file, text]) => splitPolicy(file, text));
    expect(docs.map((d) => d.documentId).sort()).toEqual(["credit-terms", "discounts", "returns"]);
    for (const doc of docs) {
      expect(doc.passages.length).toBeGreaterThanOrEqual(4);
      expect(doc.passages[0]!.line).toBe(4); // title, owner, blank, then rule 1
    }
  });

  it("gives the shared-tier set a 20% new-customer limit and the dedicated one 10%", () => {
    const firstRule = (set: keyof typeof POLICY_SETS) => splitPolicy("discounts.md", POLICY_SETS[set]["discounts.md"]!).passages[0]!.content;
    expect(firstRule("a")).toMatch(/new customer may get up to 20% off/);
    expect(firstRule("b")).toMatch(/new customer may get up to 10% off/);
  });

  it("marks each set with a price list no other set mentions", () => {
    const text = (set: keyof typeof POLICY_SETS) => Object.values(POLICY_SETS[set]).join("\n");
    expect(text("a")).toContain("Saffron");
    expect(text("a")).not.toContain("Indigo");
    expect(text("b")).toContain("Indigo");
    expect(text("b")).not.toContain("Saffron");
  });
});
