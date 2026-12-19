import { describe, expect, it } from "vitest";
import { MAX_RULES, PolicyFormatError, passageText, splitPolicy } from "../../src/retrieval/split";

const DOC = ["# Discounts", "Owner: Sales manager.", "", "1. First rule.", "2. Second rule.", "", "3. Third rule."].join("\n");

describe("splitPolicy", () => {
  it("makes one passage per numbered rule, with the line it sits on", () => {
    expect(splitPolicy("discounts.md", DOC)).toEqual({
      documentId: "discounts",
      file: "discounts.md",
      title: "Discounts",
      passages: [
        { line: 4, content: "First rule." },
        { line: 5, content: "Second rule." },
        { line: 7, content: "Third rule." },
      ],
    });
  });

  it("counts lines the same in a file saved on Windows", () => {
    expect(splitPolicy("discounts.md", DOC.replaceAll("\n", "\r\n")).passages.map((p) => p.line)).toEqual([4, 5, 7]);
  });

  it("refuses a document with no title, no rules or loose text between rules", () => {
    expect(() => splitPolicy("d.md", "1. A rule")).toThrow(/first line must be the title/);
    expect(() => splitPolicy("d.md", "# Title\nJust prose.")).toThrow(/no numbered rules/);
    expect(() => splitPolicy("d.md", "# T\n1. Rule one\nwhich continues here")).toThrow(/line 3: .*one line/);
  });

  it("refuses bad file names and documents that are too large", () => {
    expect(() => splitPolicy("Discounts.MD", DOC)).toThrow(PolicyFormatError);
    expect(() => splitPolicy("../x.md", DOC)).toThrow(PolicyFormatError);
    const many = ["# T", ...Array.from({ length: MAX_RULES + 1 }, (_, i) => `${i + 1}. Rule.`)].join("\n");
    expect(() => splitPolicy("t.md", many)).toThrow(/41 rules; the limit is 40/);
    expect(() => splitPolicy("t.md", `# T\n1. ${"x".repeat(8_000)}`)).toThrow(/limit is 8000/);
  });

  it("embeds the title with each rule, so the topic travels with it", () => {
    expect(passageText("Returns", { line: 4, content: "Within 14 days." })).toBe("Returns: Within 14 days.");
  });
});
