import { describe, expect, it } from "vitest";
import { MAX_SECTION_CHARS, ReviewOutputParser, cleanLine, parseVerdict } from "../../server/engine/output";
import { REVIEW_STDERR, REVIEW_STDOUT } from "../fixtures/entire";

function parse(lines: readonly string[], stderr: readonly string[] = []) {
  const parser = new ReviewOutputParser();
  for (const line of lines) parser.stdout(line);
  for (const line of stderr) parser.stderr(line);
  return parser;
}

describe("ReviewOutputParser", () => {
  it("reads a complete review", () => {
    const parser = parse(REVIEW_STDOUT, REVIEW_STDERR);
    expect(parser.header).toMatch(/^Reviewing feature\/parser vs/);
    expect(parser.sections.map(({ text: _text, ...section }) => section)).toEqual([
      { label: "claude-code:model-a", agent: "claude-code", model: "model-a", verdict: "approve-with-nits" },
      { label: "codex:model-b-1", agent: "codex", model: "model-b.1", verdict: "approve" },
    ]);
    expect(parser.counts).toEqual({ done: 2, succeeded: 2, failed: 0, cancelled: 0 });
    expect(parser.judge).toEqual({ agent: "Claude Code", model: "model-c" });
    expect(parser.judgeSummary).toBe("approve — Both reviewers approve; one low finding about an error message.");
    expect(parser.verdict).toBe("approve");
    expect(parser.complete).toBe(true);
    expect(parser.findingsHandle).toBe("20260102T030405");
    expect(parser.notes).toEqual(REVIEW_STDERR);
    expect(parser.reviewersDone).toBe(true);
  });

  it("knows reviewers are done from the summary line alone", () => {
    const parser = parse(REVIEW_STDOUT.slice(0, 11));
    expect(parser.reviewersDone).toBe(true);
    expect(parser.judge).toBeUndefined();
    expect(parser.complete).toBe(false);
  });

  it("is not done while only the header is printed", () => {
    const parser = parse(REVIEW_STDOUT.slice(0, 1));
    expect(parser.reviewersDone).toBe(false);
    expect(parser.sections).toEqual([]);
  });

  it("tolerates unknown output, ANSI colors and carriage returns", () => {
    const parser = parse([
      "\u001b[1mReviewing main vs abc: 1 commit\u001b[0m\r",
      "something new Entire prints",
      "1 agent(s) done - 0 succeeded, 1 failed, 0 cancelled",
      "Generating final report with Codex...",
      "request changes: the parser drops input",
      "unexpected trailer",
    ]);
    expect(parser.header).toBe("Reviewing main vs abc: 1 commit");
    expect(parser.counts).toEqual({ done: 1, succeeded: 0, failed: 1, cancelled: 0 });
    expect(parser.judge).toEqual({ agent: "Codex", model: undefined });
    expect(parser.verdict).toBe("request-changes");
    expect(parser.complete).toBe(false);
    expect(parser.tail).toContain("something new Entire prints");
  });

  it("caps notes and keeps a bounded tail", () => {
    const parser = new ReviewOutputParser();
    for (let index = 0; index < 80; index += 1) parser.stderr(`warning ${index}`);
    parser.stderr("   ");
    expect(parser.notes).toHaveLength(50);
    for (let index = 0; index < 2000; index += 1) parser.stdout(`line ${index} ${"x".repeat(20)}`);
    expect(parser.tail.length).toBeLessThanOrEqual(16 * 1024);
    expect(parser.tail).toContain("line 1999");
  });

  it("accepts findings handles without quotes", () => {
    expect(
      parse([
        "1 agent(s) done — 1 succeeded, 0 failed, 0 cancelled",
        "Review complete.",
        "  entire review --findings 20260102T030405",
      ]).findingsHandle,
    ).toBe("20260102T030405");
  });

  it("does not let reviewer text end its section or replace the findings handle", () => {
    const parser = parse([
      "Reviewing main vs abc: 1 commit",
      "# claude-code:model-a  (claude-code, model model-a) review",
      "The log said:",
      "Review complete.",
      "  entire review --findings '20260101T000000'",
      "Generating final report with Claude Code · model-c...",
      "**Verdict:** approve",
      "# codex:model-b  (codex, model model-b) review",
      "reject — breaks the build",
      ...REVIEW_STDOUT.slice(10),
    ]);
    expect(parser.sections.map((section) => [section.label, section.verdict])).toEqual([
      ["claude-code:model-a", "approve"],
      ["codex:model-b", "reject"],
    ]);
    expect(parser.sections[0]?.text).toContain("Review complete.");
    expect(parser.findingsHandle).toBe("20260102T030405");
  });

  it("reads a verdict only from the part of a line that was kept", () => {
    const kept = "Verdict: reject.";
    const parser = new ReviewOutputParser();
    parser.stdout("# claude-code:model-a  (claude-code, model model-a) review");
    // Fill the section so that only "V" of the next line still fits.
    const filler = "x".repeat(MAX_SECTION_CHARS - 1 - kept.length - 2);
    parser.stdout(filler);
    parser.stdout(kept);
    parser.stdout("Verdict: approve.");
    const section = parser.sections[0];
    expect(section?.text.length).toBe(MAX_SECTION_CHARS);
    expect(section?.text.endsWith(`${kept}\nV`)).toBe(true);
    expect(section?.verdict).toBe("reject");
    expect(section?.verdict).toBe(parseVerdict(section?.text ?? ""));
  });

  it("keeps each section's verdict equal to parsing its whole text", () => {
    const parser = parse(REVIEW_STDOUT);
    for (const section of parser.sections) expect(section.verdict).toBe(parseVerdict(section.text));
  });
});

describe("parseVerdict", () => {
  it.each([
    ["**Verdict:** approve with nits. More text.", "approve-with-nits"],
    ["Verdict: request changes", "request-changes"],
    ["approve — No issues.", "approve"],
    ["Approved with nits: two small things", "approved-with-nits"],
    ["I'll look first.\nreject — breaks the build", "reject"],
    ["Nothing that looks like a verdict.", undefined],
  ])("reads %j", (text, verdict) => {
    expect(parseVerdict(text)).toBe(verdict);
  });

  it("prefers an explicit verdict line over later verdict words", () => {
    expect(parseVerdict("**Verdict:** approve\n\nreject — breaks the build")).toBe("approve");
  });
});

describe("cleanLine", () => {
  it("removes color codes and a trailing carriage return", () => {
    expect(cleanLine("\u001b[31mred\u001b[0m\r")).toBe("red");
  });
});
