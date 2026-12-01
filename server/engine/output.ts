import type { FindingCounts, ReviewScope, ReviewerCounts } from "../../shared/run-state";

/**
 * Reads `entire review`'s plain-text output (Entire CLI 0.13). Non-TTY stdout is:
 *
 *   Reviewing <branch> vs <base>: N commit(s), N file(s) changed, N uncommitted
 *   (nothing until every reviewer finished)
 *   # <slot label>  (<agent>, model <model>) review
 *   <reviewer text>
 *   N agent(s) done — S succeeded, F failed, C cancelled
 *   Generating final report with <Agent> · <model>...
 *   <judge text>
 *   Review complete.
 *   Browse findings:
 *     entire review --findings '<handle>'
 *
 * stderr carries `Note: …` lines. Lines that match nothing are kept only in the output tail, so
 * changes in Entire's output degrade the parsed details but never break a run.
 */

export interface ReviewSection {
  label: string;
  agent: string;
  model?: string;
  verdict?: string;
}

export const MAX_SECTION_CHARS = 64 * 1024;
const MAX_JUDGE_CHARS = 16 * 1024;
const MAX_NOTES = 50;
const MAX_NOTE_CHARS = 1000;
const MAX_TAIL_CHARS = 16 * 1024;

const HEADER = /^Reviewing (.+?) vs (.+?):\s*(.*)$/;
const SECTION = /^#\s+(\S+)\s+\((\S+?),\s*model\s+(.+?)\)\s+review\s*$/;
const SECTION_WITHOUT_MODEL = /^#\s+(\S+)\s+\((\S+?)\)\s+review\s*$/;
const COUNTS = /^(\d+)\s+agent\(s\)\s+done\s*[—–-]+\s*(\d+)\s+succeeded,\s*(\d+)\s+failed,\s*(\d+)\s+cancelled/i;
const GENERATING = /^Generating final report with\s+(.+?)(?:\s+·\s+(.+?))?\s*(?:\.\.\.|…)?\s*$/;
const COMPLETE = /^Review complete\.?\s*$/;
const FINDINGS = /^\s*entire review --findings\s+(?:'([^']+)'|"([^"]+)"|(\S+))\s*$/;

const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

export function cleanLine(line: string): string {
  return line.replace(ANSI, "").replace(/\r$/, "");
}

const VERDICT_LABEL = /^\s*[*_]*verdict[*_]*\s*:?\s*[*_]*\s*:?\s*([A-Za-z][A-Za-z -]*?)\s*(?:[.:;,—–]|\s-\s|$)/i;
const VERDICT_WORDS =
  /^\s*[*_]*(approve(?:d)?(?:[- ]with[- ]nits)?|request(?:ed)?[- ]changes|changes[- ]requested|needs[- ]changes|reject(?:ed)?|block(?:ed|ing)?)\b/i;

function normalizeVerdict(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, "-");
}

/**
 * Follows the verdict of text that grows line by line: the last explicit `Verdict: …` line, else
 * the last line that starts with a verdict word (`approve — …`).
 */
export class VerdictScanner {
  private labelled?: string;
  private worded?: string;

  push(line: string): string | undefined {
    const label = VERDICT_LABEL.exec(line);
    if (label?.[1]) {
      this.labelled = normalizeVerdict(label[1]);
    } else {
      const words = VERDICT_WORDS.exec(line);
      if (words?.[1]) this.worded = normalizeVerdict(words[1]);
    }
    return this.verdict;
  }

  get verdict(): string | undefined {
    return this.labelled ?? this.worded;
  }
}

/** A reviewer's or the judge's verdict, normalized like `approve-with-nits`. */
export function parseVerdict(text: string): string | undefined {
  const scanner = new VerdictScanner();
  for (const line of text.split("\n")) scanner.push(line);
  return scanner.verdict;
}

/** `Reviewing <branch> vs <base>: 3 commits, 7 files changed, 2 uncommitted`. */
export function parseScope(header: string): ReviewScope | undefined {
  const match = HEADER.exec(header);
  if (!match) return undefined;
  const scope: ReviewScope = { branch: match[1] as string, base: match[2] as string };
  const details = match[3] ?? "";
  const number = (pattern: RegExp) => {
    const found = pattern.exec(details);
    return found ? Number(found[1]) : undefined;
  };
  const commits = number(/(\d+)\s+commits?\b/);
  const filesChanged = number(/(\d+)\s+files?\s+changed\b/);
  const uncommitted = number(/(\d+)\s+uncommitted\b/);
  if (commits !== undefined) scope.commits = commits;
  if (filesChanged !== undefined) scope.filesChanged = filesChanged;
  if (uncommitted !== undefined) scope.uncommitted = uncommitted;
  return scope;
}

const FINDING = /^\s*(?:[-*]|\d+\.)\s+\*{0,2}\[(critical|high|medium|low|info|nit|minor|major)\]/i;

/** Findings in review text: list items that start with a severity, such as `- [low] a.ts:3: …`. */
export function countFindings(text: string): FindingCounts {
  const bySeverity: Record<string, number> = {};
  let total = 0;
  for (const line of text.split("\n")) {
    const match = FINDING.exec(line);
    if (!match) continue;
    const severity = (match[1] as string).toLowerCase();
    bySeverity[severity] = (bySeverity[severity] ?? 0) + 1;
    total += 1;
  }
  return { total, bySeverity };
}

/** Adds finding counts together. */
export function sumFindings(counts: readonly FindingCounts[]): FindingCounts {
  const bySeverity: Record<string, number> = {};
  let total = 0;
  for (const entry of counts) {
    total += entry.total;
    for (const [severity, count] of Object.entries(entry.bySeverity)) {
      bySeverity[severity] = (bySeverity[severity] ?? 0) + count;
    }
  }
  return { total, bySeverity };
}

function appendCapped(current: string, line: string, cap: number): string {
  if (current.length >= cap) return current;
  const next = current === "" ? line : `${current}\n${line}`;
  return next.length > cap ? next.slice(0, cap) : next;
}

type Mode = "start" | "section" | "summary" | "judge" | "complete";

export class ReviewOutputParser {
  header?: string;
  scope?: ReviewScope;
  readonly sections: (ReviewSection & { text: string })[] = [];
  counts?: ReviewerCounts;
  judge?: { agent: string; model?: string };
  judgeText = "";
  complete = false;
  findingsHandle?: string;
  readonly notes: string[] = [];
  tail = "";
  private mode: Mode = "start";
  private readonly sectionScanners: VerdictScanner[] = [];

  /** True once Entire printed the summary line or started the judge: all reviewers are done. */
  get reviewersDone(): boolean {
    return this.counts !== undefined || this.judge !== undefined;
  }

  get verdict(): string | undefined {
    return parseVerdict(this.judgeText);
  }

  stdout(rawLine: string): void {
    const line = cleanLine(rawLine);
    this.tail = (this.tail + line + "\n").slice(-MAX_TAIL_CHARS);

    // Markers count only where Entire prints them, so a reviewer quoting one cannot end its own
    // section early or replace the findings handle.
    const findings =
      this.mode === "summary" || this.mode === "judge" || this.mode === "complete" ? FINDINGS.exec(line) : null;
    if (findings) {
      this.findingsHandle = findings[1] ?? findings[2] ?? findings[3];
      return;
    }
    if (this.mode === "start") {
      const header = HEADER.exec(line);
      if (header) {
        this.header = line;
        this.scope = parseScope(line);
        return;
      }
    }
    const section = SECTION.exec(line) ?? SECTION_WITHOUT_MODEL.exec(line);
    if (section && this.mode !== "judge" && this.mode !== "complete") {
      this.sections.push({
        label: section[1] as string,
        agent: section[2] as string,
        model: section[3],
        text: "",
      });
      this.sectionScanners.push(new VerdictScanner());
      this.mode = "section";
      return;
    }
    const counts = this.mode === "start" || this.mode === "section" ? COUNTS.exec(line) : null;
    if (counts) {
      this.counts = {
        done: Number(counts[1]),
        succeeded: Number(counts[2]),
        failed: Number(counts[3]),
        cancelled: Number(counts[4]),
      };
      this.mode = "summary";
      return;
    }
    // Entire prints it right after the summary line; the judge process shows judging otherwise.
    const generating = this.mode === "summary" ? GENERATING.exec(line) : null;
    if (generating) {
      this.judge = { agent: (generating[1] as string).trim(), model: generating[2]?.trim() };
      this.mode = "judge";
      return;
    }
    if ((this.mode === "summary" || this.mode === "judge") && COMPLETE.test(line)) {
      this.complete = true;
      this.mode = "complete";
      return;
    }

    if (this.mode === "section") {
      const current = this.sections[this.sections.length - 1];
      const scanner = this.sectionScanners[this.sectionScanners.length - 1];
      if (current && scanner) {
        const before = current.text;
        current.text = appendCapped(current.text, line, MAX_SECTION_CHARS);
        // Only text that was kept counts: when the cap cut this line, just its kept start.
        if (current.text.length !== before.length) {
          const kept = current.text.slice(before === "" ? 0 : before.length + 1);
          const verdict = scanner.push(kept);
          if (verdict) current.verdict = verdict;
        }
      }
    } else if (this.mode === "judge") {
      this.judgeText = appendCapped(this.judgeText, line, MAX_JUDGE_CHARS);
    }
  }

  stderr(rawLine: string): void {
    const line = cleanLine(rawLine).trim();
    if (line === "" || this.notes.length >= MAX_NOTES) return;
    this.notes.push(line.length > MAX_NOTE_CHARS ? `${line.slice(0, MAX_NOTE_CHARS)}…` : line);
  }

  /** The judge's text without surrounding blank lines. */
  get judgeSummary(): string | undefined {
    const text = this.judgeText.trim();
    return text === "" ? undefined : text;
  }
}
