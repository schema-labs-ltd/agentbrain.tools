import { describe, expect, it } from "vitest";
import { compareLines } from "../src/core/revisions.js";

describe("document comparison", () => {
  it("retains line numbers and orders a replacement with deletions first", () => {
    expect(compareLines("Heading\none\ntwo\nend", "Heading\nnew\nend")).toEqual([
      { before: 1, after: 1, text: "Heading" },
      { before: 2, text: "one" },
      { before: 3, text: "two" },
      { after: 2, text: "new" },
      { before: 4, after: 3, text: "end" },
    ]);
  });

  it("treats CRLF, CR and LF alike while preserving whitespace, final blank lines and empty documents", () => {
    expect(compareLines("", "")).toEqual([]);
    expect(compareLines("", "new")).toEqual([{ after: 1, text: "new" }]);
    expect(compareLines("old", "")).toEqual([{ before: 1, text: "old" }]);
    expect(compareLines("1\r\n2\r3\n", "1\n2\n3")).toEqual([
      { before: 1, after: 1, text: "1" },
      { before: 2, after: 2, text: "2" },
      { before: 3, after: 3, text: "3" },
      { before: 4, text: "" },
    ]);
    expect(compareLines("  漢字🌱", "\t漢字🌱")).toEqual([{ before: 1, text: "  漢字🌱" }, { after: 1, text: "\t漢字🌱" }]);
  });

  it("reconstructs both versions with the fewest edits even with repeated lines", () => {
    // Exhaust all pairs of short documents. Enumerate subsequences independently of the implementation.
    const words = [""];
    for (let n = 1; n <= 4; n++) {
      for (let i = 0; i < 2 ** n; i++) words.push(i.toString(2).padStart(n, "0"));
    }
    const subsequences = words.map((w) => words.filter((s) => new RegExp(s.split("").join(".*")).test(w)));
    for (const [i, a] of words.entries()) {
      for (const [j, b] of words.entries()) {
        const result = compareLines(a.split("").join("\n"), b.split("").join("\n"))!;
        for (const [key, word] of [["before", a], ["after", b]] as const) {
          const lines = result.filter((l) => l[key] !== undefined);
          expect(lines.map((l) => l.text).join("")).toBe(word);
          expect(lines.map((l) => l[key])).toEqual(Array.from(word, (_, k) => k + 1));
        }
        const common = subsequences[i]!.filter((s) => subsequences[j]!.includes(s));
        expect(result.filter((l) => l.before && l.after)).toHaveLength(Math.max(...common.map((s) => s.length)));
      }
    }
  });

  it("bounds the work even for completely different or blank lines", () => {
    const limit = "old\n".repeat(1_999) + "old";
    expect(compareLines(limit, limit.replaceAll("old", "new"))).toHaveLength(4_000);
    expect(compareLines(limit + "\n", "x")).toBeUndefined();
    expect(compareLines("", "\n".repeat(2_000))).toBeUndefined();
  });
});
