import { capitalize, formatDuration, formatTimer, type Tone } from "../shared/review-format";
import type { TimelineRow, TimelineRowReviewer } from "../shared/timeline-row";
import { copy } from "./copy";
import { elapsedMs, endWithin, formatTimeOfDay, startWithin } from "./format";
import type { StatusView } from "./run-view";

/** A live row with no update for this long is stale: its timer stops. */
export const STALE_AFTER_MS = 90_000;

const LIVE = new Set(["starting", "reviewing", "judging", "finishing", "stopping"]);

export interface Segment {
  text: string;
  tone?: Tone | "running";
  /** Numbers that change use tabular figures. */
  tabular?: boolean;
}

export interface RowSummary {
  status: StatusView;
  segments: Segment[];
  /** `Entire review, {phase or verdict}, {progress}`. */
  accessibility: string;
  live: boolean;
  stale: boolean;
  failed: boolean;
}

function asTone(value: string | undefined): Tone {
  return value === "success" || value === "warning" || value === "danger" ? value : "neutral";
}

/**
 * The judge's line in an expanded live row: waiting, combining the reviews, or finished. A state
 * this version does not know shows no line.
 */
export function rowJudgeText(judge: NonNullable<TimelineRow["judge"]>): string | undefined {
  switch (judge.state) {
    case "waiting":
      return copy.timeline.judgeStarts(judge.label);
    case "running":
      return copy.timeline.judgeRunning(judge.label);
    case "done":
      // The run can still be finishing (the status command) after the judge ended.
      return copy.timeline.judgeDone(judge.label);
    default:
      return undefined;
  }
}

/** The collapsed line of the timeline row. */
export function rowSummary(row: TimelineRow, nowMs: number): RowSummary {
  const phase = row.phase;
  const live = LIVE.has(phase);
  const updated = row.updatedAt ? Date.parse(row.updatedAt) : Number.NaN;
  const stale = live && Number.isFinite(updated) && nowMs - updated > STALE_AFTER_MS;
  const duration = formatDuration(elapsedMs(row.startedAt, row.endedAt, nowMs));
  const segments: Segment[] = [];
  let status: StatusView;
  let failed = false;

  if (live) {
    status = stale ? { kind: "circle", tone: "neutral", label: "Not updating" } : { kind: "spinner", tone: "running", label: "Running" };
    const title = copy.phaseTitle[phase as keyof typeof copy.phaseTitle] ?? copy.phaseTitle.updating;
    segments.push({ text: copy.timeline.title }, { text: title });
    if (phase === "reviewing" && row.reviewers && row.reviewers.length > 0) {
      const done = row.reviewers.filter((reviewer) => !["waiting", "starting", "running"].includes(reviewer.state)).length;
      if (done > 0) segments.push({ text: copy.timeline.doneCount(done, row.reviewers.length) });
    }
    segments.push(
      stale
        ? { text: copy.timeline.noUpdateSince(formatTimeOfDay(row.updatedAt!)) }
        : { text: formatTimer(elapsedMs(row.startedAt, undefined, nowMs)), tabular: true },
    );
  } else if (phase === "done") {
    const tone = asTone(row.verdict?.tone);
    const problems = row.problemsCount ?? 0;
    status =
      problems > 0
        ? { kind: "warning", tone: "warning", label: "Done with problems" }
        : tone === "danger"
          ? { kind: "alert", tone: "danger", label: row.verdict?.value ?? "Done" }
          : { kind: "check", tone: tone === "success" ? "success" : "neutral", label: tone === "success" ? "Approved" : "Done" };
    segments.push({ text: copy.timeline.title }, { text: row.verdict?.value ?? "No verdict", tone });
    if ((row.findingsCount ?? 0) > 0) segments.push({ text: copy.timeline.finding(row.findingsCount!) });
    if (problems > 0) segments.push({ text: copy.problemCount(problems) });
    segments.push({ text: duration, tabular: true });
  } else if (phase === "failed") {
    failed = true;
    status = { kind: "x", tone: "danger", label: "Failed" };
    segments.push({ text: copy.timeline.failed, tone: "danger" });
    if (typeof row.exitCode === "number") segments.push({ text: copy.timeline.exitCode(row.exitCode), tone: "danger" });
    if ((row.problemsCount ?? 0) > 0) segments.push({ text: copy.problemCount(row.problemsCount!), tone: "warning" });
    segments.push({ text: duration, tone: "danger", tabular: true });
  } else if (phase === "stopped") {
    status = { kind: "stop", tone: "neutral", label: "Stopped" };
    segments.push({ text: copy.timeline.stopped });
    if ((row.problemsCount ?? 0) > 0) segments.push({ text: copy.problemCount(row.problemsCount!), tone: "warning" });
    segments.push({ text: duration, tabular: true });
  } else {
    status = { kind: "circle", tone: "neutral", label: copy.phaseTitle.updating };
    segments.push({ text: copy.timeline.title }, { text: copy.phaseTitle.updating });
  }

  const [first, ...rest] = segments.map((segment) => segment.text);
  return {
    status,
    segments,
    accessibility: [first, ...rest].join(", "),
    live,
    stale,
    failed,
  };
}

export interface RowReviewerLine {
  status: StatusView;
  label: string;
  text: string;
}

/** A reviewer in the expanded row: `◌ Claude Code · model` / `Running npm test · 1:04`. */
export function rowReviewerLine(
  reviewer: TimelineRowReviewer,
  phase: string,
  nowMs: number,
  runEndedAt?: string,
  runStartedAt?: string,
): RowReviewerLine {
  const timer = reviewer.startedAt
    ? formatTimer(elapsedMs(startWithin(reviewer.startedAt, runStartedAt), endWithin(reviewer.endedAt, runEndedAt), nowMs))
    : undefined;
  const withTimer = (text: string) => (timer ? `${text} · ${timer}` : text);
  const verdict = reviewer.verdict ? capitalize(reviewer.verdict) : undefined;
  const findings = reviewer.findings !== undefined ? (reviewer.findings === 0 ? "no findings" : copy.timeline.finding(reviewer.findings)) : undefined;
  switch (reviewer.state) {
    case "waiting":
      return { status: { kind: "circle", tone: "neutral", label: "Waiting" }, label: reviewer.label, text: copy.waitingToStart };
    case "starting":
      return { status: { kind: "spinner", tone: "running", label: "Starting" }, label: reviewer.label, text: copy.startingReviewer };
    case "running":
      return {
        status: { kind: "spinner", tone: "running", label: "Running" },
        label: reviewer.label,
        text: withTimer(reviewer.activity ?? copy.liveUnavailable),
      };
    case "finished":
      return { status: { kind: "check", tone: "neutral", label: "Finished" }, label: reviewer.label, text: withTimer("Finished") };
    case "succeeded":
      return {
        status: { kind: "check", tone: asTone(reviewer.tone) === "neutral" ? "success" : asTone(reviewer.tone), label: "Succeeded" },
        label: reviewer.label,
        text: [verdict, findings].filter(Boolean).join(", ") || "Succeeded",
      };
    case "unrecorded":
      return { status: { kind: "warning", tone: "warning", label: copy.notRecorded }, label: reviewer.label, text: copy.notRecorded };
    case "failed":
      return { status: { kind: "x", tone: "danger", label: copy.failed }, label: reviewer.label, text: withTimer(copy.failed) };
    case "cancelled":
      return {
        status: { kind: "stop", tone: "neutral", label: copy.cancelled },
        label: reviewer.label,
        text: withTimer(phase === "stopped" ? copy.stopped : copy.cancelled),
      };
    case "stopped":
      return { status: { kind: "stop", tone: "neutral", label: copy.stopped }, label: reviewer.label, text: withTimer(copy.stopped) };
    default:
      return { status: { kind: "circle", tone: "neutral", label: copy.statusUnknown }, label: reviewer.label, text: copy.statusUnknown };
  }
}
