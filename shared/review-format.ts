import type { FindingCounts, Reviewer } from "./run-state";

/**
 * Display rules shared by the daemon (timeline rows, findings messages) and the app (panel,
 * timeline renderer). Plain functions only: no Node or React Native APIs.
 */

export type Tone = "success" | "warning" | "danger" | "neutral";

const AGENT_NAMES: Record<string, string> = {
  "claude-code": "Claude Code",
  claude: "Claude Code",
  codex: "Codex",
};

/** Entire's agent id as a name: `claude-code` → "Claude Code", others as printed. */
export function agentDisplayName(agent: string | undefined): string | undefined {
  if (!agent) return undefined;
  return AGENT_NAMES[agent.toLowerCase()] ?? agent;
}

/** `{agent name} · {model}`, either part left out when unknown. */
export function agentLabel(agent: string | undefined, model: string | undefined): string {
  return [agentDisplayName(agent), model].filter(Boolean).join(" · ");
}

/** A reviewer's label, falling back to Entire's slot key. */
export function reviewerLabel(reviewer: { key: string; agent?: string; model?: string }): string {
  return agentLabel(reviewer.agent, reviewer.model) || reviewer.key;
}

export function normalizeVerdictText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[-_]+/g, " ")
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const VERDICTS: { words: readonly string[]; value: string; tone: Tone }[] = [
  { words: ["approve with nits", "approved with nits"], value: "Approve with nits", tone: "success" },
  { words: ["approve", "approved"], value: "Approve", tone: "success" },
  { words: ["comment", "neutral"], value: "Comment", tone: "neutral" },
  {
    words: ["request changes", "changes requested", "needs changes", "needs work"],
    value: "Request changes",
    tone: "danger",
  },
  { words: ["reject", "rejected"], value: "Reject", tone: "danger" },
  { words: ["block", "blocked"], value: "Block", tone: "danger" },
];

export interface VerdictDisplay {
  value: string;
  tone: Tone;
  /** False for "No verdict". */
  known: boolean;
}

export const NO_VERDICT = "No verdict";

/** Entire's verdict text as shown: a known verdict with its tone, else as printed, capitalized. */
export function verdictDisplay(raw: string | undefined): VerdictDisplay {
  const normalized = raw ? normalizeVerdictText(raw) : "";
  if (!normalized) return { value: NO_VERDICT, tone: "neutral", known: false };
  const match = VERDICTS.find((entry) => entry.words.includes(normalized));
  if (match) return { value: match.value, tone: match.tone, known: true };
  return { value: capitalize(raw!.trim()), tone: "neutral", known: true };
}

/** The verdict a line starts with, when its first words are a known verdict. */
export function leadingVerdict(line: string): string | undefined {
  const normalized = normalizeVerdictText(line);
  for (const entry of VERDICTS) {
    for (const words of entry.words) {
      if (normalized === words || normalized.startsWith(`${words} `)) return words;
    }
  }
  return undefined;
}

/** Whether a text is exactly a known verdict, such as "approve" or "request-changes". */
export function isVerdictText(text: string): boolean {
  const normalized = normalizeVerdictText(text);
  return normalized !== "" && VERDICTS.some((entry) => entry.words.includes(normalized));
}

/**
 * A judge line's leading words (up to four, joined by spaces, dashes or underscores) and the
 * separator after them: a colon, an em or en dash, or a hyphen followed by a space.
 */
const JUDGE_PREFIX = /^([A-Za-z]+(?:[\s_-]+[A-Za-z]+){0,3})\s*(?::|—|–|-(?=\s))\s*/;

/**
 * Splits Entire's judge line `verdict — summary` into its parts. Entire also writes
 * `Approve with nits: summary`, so a colon, an en dash or a spaced hyphen separates as well, in
 * any casing and spacing. Only a known verdict before the separator counts as one: any other line
 * is kept whole, separator included (only its first letter is capitalized).
 */
export function splitJudgeLine(line: string): { verdict?: string; summary?: string } {
  const trimmed = line.trim();
  const prefix = JUDGE_PREFIX.exec(trimmed);
  if (prefix && isVerdictText(prefix[1] as string)) {
    const summary = trimmed.slice(prefix[0].length).trim();
    return { verdict: (prefix[1] as string).trim(), ...(summary ? { summary: capitalize(summary) } : {}) };
  }
  if (isVerdictText(trimmed)) return { verdict: trimmed };
  return { verdict: leadingVerdict(trimmed), ...(trimmed ? { summary: capitalize(trimmed) } : {}) };
}

/**
 * The judge's summary for display, without Entire's leading `verdict — ` (only a known verdict
 * is stripped): the verdict already shows on its own. Later lines are kept; a first line that is
 * only the verdict is dropped.
 */
export function judgeSummaryText(text: string): string {
  const [first = "", ...rest] = text.trim().split("\n");
  const { summary } = splitJudgeLine(first);
  return [summary ?? "", ...rest].join("\n").trim();
}

/** The longest base ref shown in full; longer ones are cut at the end. */
export const MAX_BASE_REF_LENGTH = 40;

/**
 * A review's base for display: a commit SHA (7 to 40 hex characters) shortened to 7, a ref such
 * as `origin/main` in full, cut with "…" at the end only when very long.
 */
export function displayBase(base: string): string {
  if (/^[0-9a-f]{7,40}$/i.test(base)) return base.slice(0, 7);
  return base.length > MAX_BASE_REF_LENGTH ? `${base.slice(0, MAX_BASE_REF_LENGTH - 1)}…` : base;
}

export function capitalize(text: string): string {
  return text.length === 0 ? text : text[0]!.toUpperCase() + text.slice(1);
}

export const SEVERITY_ORDER = ["critical", "high", "medium", "low", "nit", "info"] as const;

export function severityTone(severity: string): Tone {
  if (severity === "critical" || severity === "high") return "danger";
  if (severity === "medium") return "warning";
  return "neutral";
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

/** Severities with counts, most severe first: `1 high, 2 low`. */
export function severityBreakdown(findings: FindingCounts): string {
  const known = SEVERITY_ORDER.filter((severity) => (findings.bySeverity[severity] ?? 0) > 0);
  const others = Object.keys(findings.bySeverity)
    .filter((severity) => !(SEVERITY_ORDER as readonly string[]).includes(severity) && (findings.bySeverity[severity] ?? 0) > 0)
    .sort();
  return [...known, ...others].map((severity) => `${findings.bySeverity[severity]} ${severity}`).join(", ");
}

/**
 * Findings for one line: `1 finding (1 low)`, or "No findings" when there are none and the
 * verdict approves. Undefined when the count would not be trustworthy.
 */
export function findingsLine(findings: FindingCounts | undefined, verdictTone: Tone | undefined): string | undefined {
  if (findings && findings.total > 0) {
    const breakdown = severityBreakdown(findings);
    return breakdown ? `${plural(findings.total, "finding", "findings")} (${breakdown})` : plural(findings.total, "finding", "findings");
  }
  if (verdictTone === "success") return "No findings";
  return undefined;
}

/** The short form for a reviewer row: `1 low`, `2 high, 1 low`, or "No findings". */
export function shortFindings(findings: FindingCounts | undefined, verdictTone: Tone | undefined): string | undefined {
  if (findings && findings.total > 0) return severityBreakdown(findings) || plural(findings.total, "finding", "findings");
  if (verdictTone === "success") return "No findings";
  return undefined;
}

/** A finished duration: `18s`, `1m 48s`, `1h 2m`. */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** A live timer: `0:42`, `1:04`, `12:05`, `1:02:10`. */
export function formatTimer(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = String(total % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${seconds}` : `${minutes}:${seconds}`;
}

/** `950 tokens`, `8.4k tokens`, `182k tokens`, `1.2M tokens`. */
export function formatTokens(count: number): string {
  if (count < 1000) return `${count} tokens`;
  if (count < 10_000) return `${trimZero((count / 1000).toFixed(1))}k tokens`;
  if (count < 1_000_000) return `${Math.round(count / 1000)}k tokens`;
  return `${trimZero((count / 1_000_000).toFixed(1))}M tokens`;
}

function trimZero(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

export function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/**
 * The activity tracker's one-line summary (`Read src/a.ts`, `Bash: git status`, `Thinking`, ...)
 * as the panel's wording (`Reading src/a.ts`, `Running git status`), at most 60 characters.
 */
export function activityLabel(summary: string): string {
  const text = summary.trim();
  const rules: [RegExp, (match: RegExpExecArray) => string][] = [
    [/^Read (.+)$/, (m) => `Reading ${m[1]}`],
    [/^(?:Edit|MultiEdit|Write|NotebookEdit) (.+)$/, (m) => `Editing ${m[1]}`],
    [/^(?:Grep|Search) in (.+)$/, (m) => `Searching in ${m[1]}`],
    [/^(?:Grep|Glob|Search)$/, () => "Searching"],
    [/^(?:List|LS) (.+)$/, (m) => `Listing ${m[1]}`],
    [/^(?:Bash|Shell): (.+)$/, (m) => `Running ${m[1]}`],
    [/^(?:Running a shell command|Running commands)$/, () => "Running a command"],
    [/^Writing review$/, () => "Writing the review"],
    [/^Done$/, () => "Finished"],
    [/^WebFetch (.+)$/, (m) => `Fetching ${m[1]}`],
    [/^(?:WebSearch|Web search)$/, () => "Searching the web"],
    [/^Agent$/, () => "Using a subagent"],
    [/^Tool: (.+)$/, (m) => `Using ${m[1]}`],
  ];
  for (const [pattern, label] of rules) {
    const match = pattern.exec(text);
    if (match) return truncate(label(match), 60);
  }
  return truncate(text, 60);
}

/** One POSIX shell argument in single quotes; `'` becomes `'\''`. */
export function quoteShellArgument(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** The command that shows a run's saved findings in Entire. */
export function findingsCommand(handle: string): string {
  return `entire review --findings ${quoteShellArgument(handle)}`;
}

/** What a reviewer row shows, before live timing is taken into account. */
export type ReviewerRowState =
  | "waiting"
  | "starting"
  | "running"
  | "finished"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "stopped"
  | "unrecorded"
  | "unknown";

export function reviewerRowState(reviewer: Pick<Reviewer, "status" | "inManifest" | "pid">): ReviewerRowState {
  switch (reviewer.status) {
    case "pending":
      return reviewer.pid === undefined ? "waiting" : "starting";
    case "running":
      return "running";
    case "finished":
      return "finished";
    case "succeeded":
      return reviewer.inManifest === false ? "unrecorded" : "succeeded";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "stopped":
      return "stopped";
    default:
      return "unknown";
  }
}
