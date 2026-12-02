import { formatCommandLine } from "../shared/command-line";
import type { PanelRepo, PanelRun } from "../shared/panel";
import {
  type ReviewerRowState,
  type Tone,
  activityLabel,
  agentLabel,
  findingsLine,
  formatDuration,
  formatTimer,
  formatTokens,
  reviewerLabel,
  reviewerRowState,
  shortFindings,
  verdictDisplay,
} from "../shared/review-format";
import { isTerminalPhase } from "../shared/run-state";
import { copy } from "./copy";
import { elapsedMs, endWithin, formatClock, formatRelative, startWithin } from "./format";

/**
 * Pure mapping from the daemon's run state to what the panel and timeline row show. Kept free of
 * React so the rules are unit-tested.
 */

export type StatusKind = "spinner" | "check" | "alert" | "x" | "stop" | "warning" | "circle" | "info";

export interface StatusView {
  kind: StatusKind;
  tone: Tone | "running";
  /** Accessibility label for the icon. */
  label: string;
}

export type LivePhase = "starting" | "reviewing" | "judging" | "finishing" | "stopping";

/** Phases the panel knows; `checking` shows as starting, anything else as "Updating". */
export function viewPhase(phase: string): LivePhase | "done" | "failed" | "stopped" | "updating" {
  if (phase === "checking") return "starting";
  if (["starting", "reviewing", "judging", "finishing", "stopping", "done", "failed", "stopped"].includes(phase)) {
    return phase as LivePhase | "done" | "failed" | "stopped";
  }
  return "updating";
}

export function isActiveRun(run: Pick<PanelRun, "phase">): boolean {
  return !isTerminalPhase(run.phase);
}

/** The run card shows the active run, else the latest; History shows the rest. */
export function splitRuns(runs: readonly PanelRun[]): { card?: PanelRun; history: PanelRun[] } {
  const card = runs.find(isActiveRun) ?? runs[0];
  return { ...(card ? { card } : {}), history: runs.filter((run) => run !== card) };
}

/** Plugin runs can be stopped while they run; runs started outside Paseo cannot (v0.1). */
export function canStop(run: PanelRun): boolean {
  if (run.origin !== "plugin" || run.stopRequested) return false;
  return ["checking", "starting", "reviewing", "judging", "finishing"].includes(run.phase);
}

const DONE_STATUSES = new Set(["finished", "succeeded", "failed", "cancelled"]);

export function reviewersDone(run: PanelRun): number {
  return run.reviewers.filter((reviewer) => DONE_STATUSES.has(reviewer.status)).length;
}

export function judgeName(run: PanelRun): string {
  return run.judge ? agentLabel(run.judge.agent, run.judge.model) : "";
}

export function liveTitle(run: PanelRun): string {
  const phase = viewPhase(run.phase);
  if (phase === "done" || phase === "failed" || phase === "stopped") return "";
  if (phase === "updating") return copy.phaseTitle.updating;
  if (run.origin === "external" && run.reviewers.length === 0 && run.gate?.roundRunning) return copy.gateRoundRunning;
  return copy.phaseTitle[phase];
}

/** The line under a live run's header. */
export function subStepLine(run: PanelRun, repo?: Pick<PanelRepo, "mode">): string | undefined {
  switch (viewPhase(run.phase)) {
    case "starting":
      if (run.phase === "checking") return run.subStep ?? copy.checkingSetup;
      if (run.subStep) return run.subStep;
      return repo?.mode === "command" ? copy.runningCommand(formatCommandLine(run.command)) : copy.waitingForEntire;
    case "reviewing": {
      const total = run.reviewers.length;
      const done = reviewersDone(run);
      if (total === 0) return copy.waitingForEntire;
      return done === 0 ? copy.reviewersWorking(total) : copy.reviewersDone(done, total);
    }
    case "judging":
      return copy.judgeCombining(judgeName(run) || copy.theJudge);
    case "finishing":
    case "stopping":
      return run.subStep;
    default:
      return undefined;
  }
}

/** The status icon of a run: live, or by its outcome. */
export function runStatus(run: PanelRun): StatusView {
  switch (run.phase) {
    case "done": {
      if (run.problems.length > 0) return { kind: "warning", tone: "warning", label: "Done with problems" };
      const verdict = verdictDisplay(run.verdict);
      if (verdict.tone === "danger") return { kind: "alert", tone: "danger", label: verdict.value };
      return { kind: "check", tone: verdict.tone === "success" ? "success" : "neutral", label: verdict.tone === "success" ? "Approved" : "Done" };
    }
    case "failed":
      return { kind: "x", tone: "danger", label: "Failed" };
    case "stopped":
      return { kind: "stop", tone: "neutral", label: "Stopped" };
    default:
      return { kind: "spinner", tone: "running", label: "Running" };
  }
}

export function runDurationMs(run: PanelRun, nowMs: number): number {
  return elapsedMs(run.startedAt ?? run.createdAt, run.endedAt, nowMs);
}

/** The title of a finished run's card: `Review complete · 1m 48s`. */
export function finishedTitle(run: PanelRun, nowMs: number): string {
  const duration = formatDuration(runDurationMs(run, nowMs));
  if (run.phase === "failed") return copy.reviewFailed(duration);
  if (run.phase === "stopped") return copy.reviewStopped(duration);
  return copy.reviewComplete(duration);
}

/** Why a failed run produced no result. */
export function failureReason(run: PanelRun): string {
  if (run.failure) return run.failure;
  const command = formatCommandLine(run.command);
  if (run.signal) return `${command} ended after a signal (${run.signal}).`;
  if (typeof run.exitCode === "number") return `${command} exited with code ${run.exitCode} before Entire produced a result.`;
  return "The review did not produce a result.";
}

export interface ReviewerLine {
  key: string;
  label: string;
  state: ReviewerRowState;
  status: StatusView;
  /** The verdict badge, for reviewers Entire reported on. */
  badge?: { label: string; tone: Tone };
  /** Line 2 after the badge. */
  text: string;
  /** Line 3 while live: turns, tokens and timer. */
  meta?: string;
  live: boolean;
}

/** Reviewers without activity this long after starting show "live activity unavailable". */
export const STARTING_GRACE_MS = 15_000;
/** Activity older than this shows "quiet for …". */
export const QUIET_AFTER_MS = 30_000;

function liveMeta(reviewer: PanelRun["reviewers"][number], nowMs: number): string | undefined {
  const parts: string[] = [];
  const activity = reviewer.activity;
  if (activity?.turns !== undefined) parts.push(copy.turns(activity.turns));
  const tokens = (activity?.inputTokens ?? 0) + (activity?.outputTokens ?? 0);
  if (activity && (activity.inputTokens !== undefined || activity.outputTokens !== undefined)) parts.push(formatTokens(tokens));
  if (reviewer.startedAt) parts.push(formatTimer(elapsedMs(reviewer.startedAt, undefined, nowMs)));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

export function reviewerLines(run: PanelRun, nowMs: number): ReviewerLine[] {
  const stopped = run.phase === "stopped";
  return run.reviewers.map((reviewer): ReviewerLine => {
    const label = reviewerLabel(reviewer);
    const runStart = run.startedAt ?? run.createdAt;
    const duration = reviewer.startedAt
      ? formatDuration(elapsedMs(startWithin(reviewer.startedAt, runStart), endWithin(reviewer.endedAt, run.endedAt), nowMs))
      : undefined;
    const withDuration = (text: string) => (duration ? `${text} · ${duration}` : text);
    const state = reviewerRowState(reviewer);
    const base = { key: reviewer.key, label, state };
    switch (state) {
      case "waiting":
        return { ...base, status: { kind: "circle", tone: "neutral", label: "Waiting" }, text: copy.waitingToStart, live: false };
      case "starting":
        return { ...base, status: { kind: "spinner", tone: "running", label: "Starting" }, text: copy.startingReviewer, live: true };
      case "running": {
        const status: StatusView = { kind: "spinner", tone: "running", label: "Running" };
        const meta = liveMeta(reviewer, nowMs);
        const activity = reviewer.activity;
        if (!activity) {
          const age = reviewer.startedAt ? elapsedMs(reviewer.startedAt, undefined, nowMs) : 0;
          const text = age < STARTING_GRACE_MS ? copy.startingReviewer : copy.liveUnavailable;
          return { ...base, status, text, ...(meta ? { meta } : {}), live: true };
        }
        const quietMs = elapsedMs(activity.updatedAt, undefined, nowMs);
        const label2 = activityLabel(activity.summary);
        const text = quietMs >= QUIET_AFTER_MS ? `${label2} · ${copy.quietFor(formatDuration(quietMs))}` : label2;
        return { ...base, status, text, ...(meta ? { meta } : {}), live: true };
      }
      case "finished":
        return {
          ...base,
          status: { kind: "check", tone: "neutral", label: copy.finished },
          text: stopped ? withDuration(copy.finished) : copy.finishedWaiting,
          live: false,
        };
      case "succeeded":
      case "unrecorded": {
        const verdict = verdictDisplay(reviewer.verdict);
        const findings = shortFindings(reviewer.findings, verdict.tone);
        const parts = [findings, duration].filter(Boolean).join(" · ");
        if (state === "unrecorded") {
          return {
            ...base,
            status: { kind: "warning", tone: "warning", label: copy.notRecorded },
            badge: { label: copy.notRecorded, tone: "warning" },
            text: duration ?? "",
            live: false,
          };
        }
        return {
          ...base,
          status: { kind: "check", tone: "success", label: "Succeeded" },
          badge: { label: verdict.value, tone: verdict.tone },
          text: parts,
          live: false,
        };
      }
      case "failed":
        return { ...base, status: { kind: "x", tone: "danger", label: copy.failed }, text: withDuration(copy.failed), live: false };
      case "cancelled":
        return {
          ...base,
          status: { kind: "stop", tone: "neutral", label: copy.cancelled },
          text: withDuration(stopped ? copy.stopped : copy.cancelled),
          live: false,
        };
      case "stopped":
        return { ...base, status: { kind: "stop", tone: "neutral", label: copy.stopped }, text: withDuration(copy.stopped), live: false };
      default:
        return { ...base, status: { kind: "circle", tone: "neutral", label: copy.statusUnknown }, text: copy.statusUnknown, live: false };
    }
  });
}

export interface JudgeLine {
  state: "waiting" | "running" | "done";
  label: string;
  text: string;
  status: StatusView;
}

/** The judge row while a run is live; a finished judge moves into the verdict block. */
export function judgeLine(run: PanelRun, nowMs: number): JudgeLine | undefined {
  const phase = viewPhase(run.phase);
  if (phase !== "starting" && phase !== "reviewing" && phase !== "judging") return undefined;
  const label = judgeName(run);
  if (phase === "judging" || run.judge?.startedAt) {
    const timer = formatTimer(elapsedMs(run.judge?.startedAt ?? run.updatedAt, undefined, nowMs));
    return { state: "running", label, text: copy.judgeRunning(timer), status: { kind: "spinner", tone: "running", label: "Running" } };
  }
  return { state: "waiting", label, text: copy.judgeWaiting, status: { kind: "circle", tone: "neutral", label: "Waiting" } };
}

/** Counts for the verdict block: `2 reviewers · 1 finding (1 low)`. */
export function countsLine(run: PanelRun): string {
  const verdict = verdictDisplay(run.verdict);
  return [copy.reviewerCount(run.reviewers.length), findingsLine(run.findings, verdict.tone)].filter(Boolean).join(" · ");
}

export function hasFindings(run: PanelRun): boolean {
  return (run.findings?.total ?? 0) > 0;
}

export interface HistoryLine {
  status: StatusView;
  title: string;
  /** Meta parts; the problem count carries the warning tone. */
  meta: { text: string; tone?: Tone }[];
}

/** One History row: outcome, then time, duration, origin and problems. */
export function historyLine(run: PanelRun, nowMs: number, agentTitle?: string): HistoryLine {
  const verdict = verdictDisplay(run.verdict);
  let title: string;
  if (run.phase === "done") {
    title = verdict.known ? [verdict.value, findingsLine(run.findings, verdict.tone)].filter(Boolean).join(" · ") : copy.doneNoVerdict;
  } else if (run.phase === "failed") {
    title = copy.failedExit(run.exitCode);
  } else if (run.phase === "stopped") {
    title = copy.stopped;
  } else {
    title = liveTitle(run);
  }
  const meta: HistoryLine["meta"] = [
    { text: formatClock(run.startedAt ?? run.createdAt, nowMs) },
    { text: formatDuration(runDurationMs(run, nowMs)) },
    { text: originText(run, agentTitle) },
  ];
  if (run.problems.length > 0) meta.push({ text: copy.problemCount(run.problems.length), tone: "warning" });
  return { status: runStatus(run), title, meta: meta.filter((part) => part.text) };
}

/** Where a run came from: an agent, this panel, or outside Paseo. */
export function originText(run: PanelRun, agentTitle?: string): string {
  if (run.origin === "external") return copy.outsidePaseo;
  if (run.startingAgentId) return copy.fromAgent(agentTitle || copy.untitledAgent);
  return copy.fromPanel;
}

export type SetupLine =
  | { kind: "running" | "unchecked"; text: string }
  | { kind: "ok" | "warnings" | "blocker"; text: string; tone: Tone };

/**
 * The setup line under the header, from the checks. Without checks it is "Checking setup…" while
 * they run, and a neutral "Setup not checked" once they failed (the error shows under it).
 */
export function setupLine(
  checks: { items: readonly { level: string; title: string }[]; entireVersion?: string } | undefined,
  failed = false,
): SetupLine {
  if (!checks) return failed ? { kind: "unchecked", text: copy.setupNotChecked } : { kind: "running", text: copy.checking };
  const blocker = checks.items.find((item) => item.level === "blocker");
  if (blocker) return { kind: "blocker", text: copy.cannotStart(blocker.title), tone: "danger" };
  const warnings = checks.items.filter((item) => item.level === "warning").length;
  if (warnings > 0) return { kind: "warnings", text: copy.readyWithWarnings(warnings, checks.entireVersion), tone: "warning" };
  return { kind: "ok", text: copy.ready(checks.entireVersion), tone: "success" };
}

/** A manual refresh that failed, and what the panel showed when it did. */
export interface RefreshFailure {
  message: string;
  /** The query's data time when the refresh failed (0 without data). */
  dataUpdatedAt: number;
  signature?: string;
}

/**
 * A manual refresh's failure while it still applies: newer data (an automatic refetch that
 * worked) or a settings change ends it.
 */
export function activeRefreshFailure(
  failure: RefreshFailure | undefined,
  current: { dataUpdatedAt: number; signature?: string },
): string | undefined {
  if (!failure) return undefined;
  return failure.dataUpdatedAt === current.dataUpdatedAt && failure.signature === current.signature ? failure.message : undefined;
}

/**
 * The line for a failed check or gate refresh. Red only when nothing can be shown; when the last
 * result stays on screen, a warning that says how old it is.
 */
export function refreshProblemLine(input: {
  subject: "checks" | "gate";
  message: string;
  /** Whether a result is still shown, and when it was checked. */
  kept: boolean;
  checkedAt?: string;
  now: number;
}): { tone: "danger" | "warning"; text: string } {
  const message = input.message.trim().replace(/\.+$/, "");
  if (!input.kept) {
    return { tone: "danger", text: input.subject === "checks" ? copy.checksFailed(message) : copy.gateUnavailable(message) };
  }
  const failed = input.subject === "checks" ? copy.checksRefreshFailed(message) : copy.gateRefreshFailed(message);
  // "From just now" says nothing: a fresh (or undated) result is just "the last result".
  const checkedMs = input.checkedAt ? Date.parse(input.checkedAt) : Number.NaN;
  const dated = Number.isFinite(checkedMs) && input.now - checkedMs >= 10_000;
  const when = dated && input.checkedAt ? formatRelative(input.checkedAt, input.now) : "";
  return { tone: "warning", text: `${failed}. ${when ? copy.showingResultFrom(when) : copy.showingLastResult}` };
}

/**
 * A failed load of a finished run's details. A run the daemon no longer has will not come back,
 * so it offers no retry.
 */
export function detailLoadProblem(error: unknown): { text: string; retryable: boolean } {
  if ((error as { code?: unknown } | null)?.code === "run_not_found") return { text: copy.fullOutputGone, retryable: false };
  const message =
    error instanceof Error ? error.message : typeof (error as { message?: unknown } | null)?.message === "string" ? (error as { message: string }).message : String(error);
  return { text: copy.fullOutputFailed(message), retryable: true };
}

/**
 * Where a finished run's output would show: "Loading the full output…", the load error with "Try again",
 * the output, or nothing when the run has none.
 */
export function outputArea(input: { loading: boolean; error?: string; output?: string }): "loading" | "error" | "output" | "none" {
  if (input.loading) return "loading";
  if (input.output) return "output";
  return input.error ? "error" : "none";
}

/**
 * What the gate card's body shows: a spinner while the first result loads, the error with "Try
 * again" when there is no result to show, else the result (a later failure shows under it).
 */
export function gateCardBody(input: { loading: boolean; refreshing: boolean; hasGate: boolean; error?: string }): "loading" | "error" | "gate" | "empty" {
  if (input.loading || (input.refreshing && !input.hasGate)) return "loading";
  if (input.hasGate) return "gate";
  return input.error ? "error" : "empty";
}

/** A request to show a run in the panel ("Open in panel"); `seq` tells repeated requests apart. */
export interface FocusRequest {
  runId: string;
  seq: number;
}

/**
 * The history run to expand for a focus request, once per request: later polls must not expand a
 * run the person collapsed again. Undefined when the request was handled or its run is not listed.
 */
export function historyFocusTarget(
  request: FocusRequest | undefined,
  handledSeq: number,
  runs: readonly Pick<PanelRun, "id">[],
): { runId: string; index: number } | undefined {
  if (!request || request.seq <= handledSeq) return undefined;
  const index = runs.findIndex((run) => run.id === request.runId);
  return index === -1 ? undefined : { runId: request.runId, index };
}

/**
 * How often the panel polls: often while a run is active, or for a short while after a review
 * was started (`boosted`), slowly otherwise (to notice outside runs).
 */
export function pollIntervalMs(runs: readonly Pick<PanelRun, "phase">[] | undefined, boosted = false): number {
  return boosted || runs?.some(isActiveRun) ? 2_000 : 10_000;
}

export type FinishedSection = "verdict" | "failure" | "stopped" | "problems" | "output" | "actions" | "reviewers" | "browse" | "notes";

/**
 * What a finished run's body shows, in order. Problems come right after the outcome on every
 * terminal card: a stopped run can leave processes behind, and any run can change the checkout.
 */
export function finishedSections(run: Pick<PanelRun, "phase" | "problems">): FinishedSection[] {
  const problems: FinishedSection[] = run.problems.length > 0 ? ["problems"] : [];
  switch (run.phase) {
    case "failed":
      return ["failure", ...problems, "output", "actions", "notes"];
    case "stopped":
      return ["stopped", ...problems, "reviewers", "notes"];
    default:
      return ["verdict", ...problems, "reviewers", "browse", "notes"];
  }
}
