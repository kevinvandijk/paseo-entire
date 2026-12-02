import type {
  Reviewer,
  ReviewerCounts,
  ReviewerStatus,
  RunPhase,
  RunProblem,
  RunState,
} from "../../shared/run-state";
import { isTerminalPhase } from "../../shared/run-state";
import type { CheckoutChange } from "./checkout";
import { codexTrustCommand } from "./checks";
import type { ManifestFile } from "./entire-files";
import { agentIdFromType, parseSourceLabel } from "./entire-files";
import { type ReviewOutputParser, countFindings, parseVerdict, sumFindings } from "./output";
import type { ObservedAgentProcess } from "./processes";

/**
 * Pure updates of a run's state from what the engine observes: reviewer processes, Entire's
 * output and its manifest. Reviewers are matched across the three by slot label, or agent and
 * model. Problem ids and copy follow the v0.1 UI spec.
 */

const PHASE_ORDER: Record<RunPhase, number> = {
  checking: 0,
  starting: 1,
  reviewing: 2,
  judging: 3,
  finishing: 4,
  stopping: 5,
  done: 6,
  failed: 6,
  stopped: 6,
};

export interface PhaseSignals {
  launched: boolean;
  reviewersSeen: boolean;
  /** The judge process was seen, or Entire printed its summary or "Generating final report". */
  judging: boolean;
  /** Entire's review is over (its process ended, or the command exited). */
  entireDone: boolean;
}

/** The phase a run is in. Phases only move forward; stopping and final phases are kept. */
export function nextPhase(current: RunPhase, signals: PhaseSignals): RunPhase {
  if (isTerminalPhase(current) || current === "stopping") return current;
  let observed: RunPhase = current;
  if (signals.entireDone) observed = "finishing";
  else if (signals.judging) observed = "judging";
  else if (signals.reviewersSeen) observed = "reviewing";
  else if (signals.launched) observed = "starting";
  return PHASE_ORDER[observed] > PHASE_ORDER[current] ? observed : current;
}

const AGENT_NAMES: Record<string, string> = { "claude-code": "Claude Code", codex: "Codex" };

/** `Codex · gpt-6.1-sol`, for titles. */
export function reviewerName(reviewer: Pick<Reviewer, "agent" | "model">): string {
  const agent = AGENT_NAMES[reviewer.agent] ?? reviewer.agent;
  return reviewer.model ? `${agent} · ${reviewer.model}` : agent;
}

function sameAgent(reviewer: Reviewer, agent: string | undefined, model: string | undefined): boolean {
  if (!agent || reviewer.agent !== agent) return false;
  return model === undefined || reviewer.model === undefined || reviewer.model === model;
}

interface WantedReviewer {
  label?: string;
  agent?: string;
  model?: string;
}

/**
 * Assigns reviewers to entries of Entire's output or manifest, in three passes so a loose match
 * cannot take a reviewer that another entry matches exactly: the slot label, then the same agent
 * and model, then (in order) a reviewer of that agent whose model or the entry's is unknown.
 */
export function matchReviewers(reviewers: readonly Reviewer[], wanted: readonly WantedReviewer[]): (Reviewer | undefined)[] {
  const result: (Reviewer | undefined)[] = wanted.map(() => undefined);
  const used = new Set<Reviewer>();
  const assign = (pick: (entry: WantedReviewer) => ((reviewer: Reviewer) => boolean) | undefined) => {
    wanted.forEach((entry, index) => {
      if (result[index]) return;
      const matches = pick(entry);
      if (!matches) return;
      const reviewer = reviewers.find((candidate) => !used.has(candidate) && matches(candidate));
      if (!reviewer) return;
      result[index] = reviewer;
      used.add(reviewer);
    });
  };
  assign((entry) => (entry.label ? (reviewer) => reviewer.label === entry.label : undefined));
  assign((entry) =>
    entry.agent && entry.model !== undefined
      ? (reviewer) => reviewer.agent === entry.agent && reviewer.model === entry.model
      : undefined,
  );
  assign((entry) => (entry.agent ? (reviewer) => sameAgent(reviewer, entry.agent, entry.model) : undefined));
  return result;
}

/** A key unique within the run: `<agent>:<model>`, with `#2`, `#3` for repeated slots. */
export function reviewerKey(agent: string, model: string | undefined, taken: ReadonlySet<string>): string {
  const base = `${agent}:${model ?? "default"}`;
  if (!taken.has(base)) return base;
  for (let index = 2; ; index += 1) {
    const key = `${base}#${index}`;
    if (!taken.has(key)) return key;
  }
}

function addReviewer(state: RunState, reviewer: Omit<Reviewer, "key">): Reviewer {
  const key = reviewerKey(reviewer.agent, reviewer.model, new Set(state.reviewers.map((entry) => entry.key)));
  const created = { key, ...reviewer };
  state.reviewers.push(created);
  return created;
}

const UNSETTLED: ReadonlySet<ReviewerStatus> = new Set(["pending", "running", "finished", "unknown"]);

/** Applies the reviewer and judge processes seen in one `ps` snapshot. */
export function applyObservedProcesses(
  state: RunState,
  observed: { reviewers: readonly ObservedAgentProcess[]; judge?: ObservedAgentProcess },
  now: string,
): void {
  // A reviewer is its process: pid and start time, so a reused pid is another reviewer.
  const alive = new Set<string>();
  for (const process of observed.reviewers) {
    const startedAt = new Date(process.startedAtMs).toISOString();
    alive.add(`${process.pid}@${startedAt}`);
    const existing =
      state.reviewers.find(
        (reviewer) => reviewer.pid === process.pid && (reviewer.startedAt === undefined || reviewer.startedAt === startedAt),
      ) ??
      state.reviewers.find(
        (reviewer) => reviewer.pid === undefined && sameAgent(reviewer, process.agent, process.model),
      );
    if (existing) {
      existing.pid = process.pid;
      existing.model ??= process.model;
      existing.startedAt ??= startedAt;
      if (existing.status === "pending" || existing.status === "unknown") existing.status = "running";
    } else {
      addReviewer(state, { agent: process.agent, model: process.model, status: "running", pid: process.pid, startedAt });
    }
  }
  for (const reviewer of state.reviewers) {
    if (reviewer.status === "running" && reviewer.pid !== undefined && !alive.has(`${reviewer.pid}@${reviewer.startedAt}`)) {
      reviewer.status = "finished";
      reviewer.endedAt ??= now;
    }
  }
  if (observed.judge) {
    state.judge = {
      ...state.judge,
      agent: observed.judge.agent,
      model: observed.judge.model ?? state.judge?.model,
      startedAt: state.judge?.startedAt ?? new Date(observed.judge.startedAtMs).toISOString(),
    };
  } else {
    markJudgeEnded(state, now);
  }
}

/**
 * Reviewers (and the judge) still marked running when the review ended have finished, or, when
 * the person stopped the review, were stopped by it. `runningAtStop` names the reviewers that
 * were still running when Stop was requested: their processes can vanish while the run is
 * stopping, which marks them finished, but Stop ended them. Reviewers that finished earlier keep
 * that.
 */
export function markReviewersFinished(
  state: RunState,
  now: string,
  options: { stopped?: boolean; runningAtStop?: ReadonlySet<string> } = {},
): void {
  for (const reviewer of state.reviewers) {
    const killedByStop = options.stopped === true && options.runningAtStop?.has(reviewer.key) === true && reviewer.status === "finished";
    if (reviewer.status === "running" || reviewer.status === "pending" || killedByStop) {
      reviewer.status = options.stopped ? "stopped" : "finished";
      reviewer.endedAt ??= now;
    }
  }
  markJudgeEnded(state, now);
}

/** A judge that started and has no end yet ends now: Entire, which runs it, has ended. */
export function markJudgeEnded(state: RunState, now: string): void {
  if (state.judge?.startedAt && !state.judge.endedAt) state.judge.endedAt = now;
}

/** Statuses of a reviewer that has not ended yet (or whose end is not known). */
const LIVE_STATUSES: ReadonlySet<ReviewerStatus> = new Set(["pending", "running", "unknown"]);

/**
 * Gives every reviewer that has left running, pending or unknown an end time, so its duration
 * stops counting. An end seen earlier (its process exiting) is kept.
 */
export function settleReviewerTimes(state: RunState, now: string): void {
  for (const reviewer of state.reviewers) {
    if (!LIVE_STATUSES.has(reviewer.status) && reviewer.startedAt) reviewer.endedAt ??= now;
  }
}

function settleFromCounts(state: RunState, counts: ReviewerCounts): void {
  // Entire reports outcomes only as totals; they settle every reviewer when nothing failed.
  if (counts.failed === 0 && counts.cancelled === 0 && counts.succeeded === counts.done) {
    for (const reviewer of state.reviewers) {
      if (UNSETTLED.has(reviewer.status)) reviewer.status = "succeeded";
    }
  }
}

function updateRunFindings(state: RunState): void {
  const counted = state.reviewers.flatMap((reviewer) => (reviewer.findings ? [reviewer.findings] : []));
  if (counted.length > 0) state.findings = sumFindings(counted);
}

/**
 * Applies what the output parser has read so far. Returns each reviewer's output by key, for the
 * run detail.
 */
export function applyOutput(state: RunState, parser: ReviewOutputParser, now: string): Map<string, string> {
  const outputs = new Map<string, string>();
  const assigned = matchReviewers(state.reviewers, parser.sections);
  parser.sections.forEach((section, index) => {
    const reviewer = assigned[index] ?? addReviewer(state, {
      agent: section.agent,
      model: section.model,
      status: parser.counts ? "unknown" : "finished",
    });
    reviewer.label = section.label;
    reviewer.model ??= section.model;
    if (section.verdict) reviewer.verdict = section.verdict;
    reviewer.findings = countFindings(section.text);
    outputs.set(reviewer.key, section.text.trim());
  });
  if (parser.sections.length > 0) updateRunFindings(state);
  if (parser.scope) state.scope = parser.scope;
  if (parser.counts) {
    state.reviewerCounts = parser.counts;
    settleFromCounts(state, parser.counts);
  }
  if (parser.judge) {
    state.judge = {
      ...state.judge,
      agent: state.judge?.agent ?? agentIdFromType(parser.judge.agent),
      model: state.judge?.model ?? parser.judge.model,
    };
  }
  const verdict = parser.verdict;
  if (verdict) state.verdict = verdict;
  if (parser.judgeSummary) state.judgeSummary = parser.judgeSummary;
  if (parser.findingsHandle) state.findingsHandle = parser.findingsHandle;
  state.stderrNotes = [...parser.notes];
  if (parser.tail) state.outputTail = parser.tail;
  settleReviewerTimes(state, now);
  return outputs;
}

function manifestStatus(status: string | undefined): ReviewerStatus {
  switch (status?.toLowerCase()) {
    case "succeeded":
    case "success":
      return "succeeded";
    case "failed":
    case "error":
      return "failed";
    case "cancelled":
    case "canceled":
      return "cancelled";
    default:
      return "unknown";
  }
}

/**
 * Applies Entire's run manifest: statuses, session ids and which reviewers it recorded. Returns
 * the outputs it holds by reviewer key.
 */
export function applyManifest(state: RunState, entry: ManifestFile, now: string): Map<string, string> {
  const outputs = new Map<string, string>();
  const { manifest } = entry;
  const matched = new Set<Reviewer>();
  const wanted = manifest.sources.map((source) => {
    const label = source.label ? parseSourceLabel(source.label) : undefined;
    return { label: label?.slot, agent: label?.agent ?? source.agent, model: label?.model };
  });
  const assigned = matchReviewers(state.reviewers, wanted);
  manifest.sources.forEach((source, index) => {
    const label = source.label ? parseSourceLabel(source.label) : undefined;
    const { agent, model } = wanted[index] as WantedReviewer;
    const reviewer = assigned[index] ?? addReviewer(state, { agent: agent ?? "unknown", model, status: "unknown" });
    matched.add(reviewer);
    reviewer.inManifest = true;
    if (label) reviewer.label = label.slot;
    reviewer.model ??= model;
    if (source.session_id) reviewer.sessionId = source.session_id;
    const status = manifestStatus(source.status);
    if (status !== "unknown") reviewer.status = status;
    if (source.output) {
      reviewer.verdict ??= parseVerdict(source.output);
      reviewer.findings ??= countFindings(source.output);
      outputs.set(reviewer.key, source.output.trim());
    }
  });
  for (const reviewer of state.reviewers) {
    if (!matched.has(reviewer)) reviewer.inManifest = false;
  }
  updateRunFindings(state);
  state.findingsHandle ??= entry.stamp;
  if (!state.judgeSummary && manifest.aggregate_output?.trim()) {
    state.judgeSummary = manifest.aggregate_output.trim().slice(0, 16 * 1024);
  }
  if (!state.verdict && manifest.aggregate_output) state.verdict = parseVerdict(manifest.aggregate_output);
  settleReviewerTimes(state, now);
  return outputs;
}

const MAX_PROBLEM_PATHS = 50;

export function postRunProblems(input: {
  state: RunState;
  /** Whether a manifest was expected: Entire's review ran. */
  manifestExpected: boolean;
  manifestFound: boolean;
  checkoutChange: CheckoutChange | null;
  /**
   * Where `cd '…' && codex` should point: the main checkout, or the workspace's own path when
   * the Codex config has its own entry for it.
   */
  codexTrustPath?: string;
}): RunProblem[] {
  const problems: RunProblem[] = [];
  const { state } = input;
  if (input.manifestExpected && !input.manifestFound) {
    problems.push({
      code: "manifest-missing",
      severity: "warning",
      title: "Entire wrote no run manifest",
      detail: "It is unknown which reviewers Entire recorded for this review.",
    });
  }
  for (const reviewer of state.reviewers) {
    const name = reviewerName(reviewer);
    if (input.manifestFound && reviewer.inManifest === false) {
      const codex = reviewer.agent === "codex";
      const trustPath = input.codexTrustPath ?? state.repoKey;
      const named = trustPath === state.repoKey ? "" : ` Codex reads the trust for ${trustPath} from its own entry.`;
      problems.push({
        code: "reviewer-unrecorded",
        severity: "warning",
        title: `${name} ran, but Entire did not record it`,
        detail: codex
          ? `Codex skips a repository's hooks until their trust is saved, so Entire has no record of this reviewer.${named} Run codex once in this repo and accept the prompts, then start a new review.`
          : "Entire has no record of this reviewer. Its output is shown if Entire printed it.",
        ...(codex ? { command: codexTrustCommand(trustPath) } : {}),
        reviewerKey: reviewer.key,
      });
    }
    if (reviewer.status === "failed" || reviewer.status === "cancelled") {
      const failed = reviewer.status === "failed";
      problems.push({
        code: failed ? "reviewer-failed" : "reviewer-cancelled",
        severity: "warning",
        title: failed ? `${name} failed` : `${name} was cancelled`,
        detail: failed ? "Entire reported this reviewer as failed." : "Entire reported this reviewer as cancelled.",
        reviewerKey: reviewer.key,
      });
    }
  }
  const counts = state.reviewerCounts;
  if (counts) {
    // Entire counts reviewers it did not record too; report what the per-reviewer rows miss.
    const knownFailed = state.reviewers.filter((reviewer) => reviewer.status === "failed").length;
    const knownCancelled = state.reviewers.filter((reviewer) => reviewer.status === "cancelled").length;
    if (counts.failed > knownFailed) {
      problems.push({
        code: "reviewer-failed",
        severity: "warning",
        title: `${counts.failed - knownFailed} reviewer(s) failed`,
        detail: "Entire reported failed reviewers it did not record.",
      });
    }
    if (counts.cancelled > knownCancelled) {
      problems.push({
        code: "reviewer-cancelled",
        severity: "warning",
        title: `${counts.cancelled - knownCancelled} reviewer(s) were cancelled`,
        detail: "Entire reported cancelled reviewers it did not record.",
      });
    }
  }
  const change = input.checkoutChange;
  if (change && change.incomplete && change.changedPaths.length === 0 && !change.headBefore) {
    problems.push(
      change.interrupted
        ? {
            code: "checkout-unverified",
            severity: "info",
            title: "The checkout could not be compared",
            detail:
              "The comparison with the checkout before the review was stopped before it finished, so changes made during the review are not listed.",
          }
        : {
            code: "checkout-unverified",
            severity: "info",
            title: "Not every changed file could be checked",
            detail:
              "The checkout had more changed files than the plugin compares, or some could not be read, so changes made during the review may not be listed.",
          },
    );
  } else if (change) {
    const count = change.changedPaths.length;
    const parts = [
      count > 0
        ? `${count} ${count === 1 ? "file" : "files"} changed while the reviewers ran.`
        : "Files changed while the reviewers ran.",
      "Codex reviewers can write in a trusted project. Check these changes before you continue.",
    ];
    if (change.headBefore && change.headAfter) {
      parts.push(`HEAD moved from ${change.headBefore.slice(0, 7)} to ${change.headAfter.slice(0, 7)}.`);
    }
    if (change.incomplete) parts.push("Not every changed file could be checked, so the list may be incomplete.");
    problems.push({
      code: "checkout-changed",
      severity: "warning",
      title: "The checkout changed during the review",
      detail: parts.join(" "),
      ...(count > 0 ? { paths: change.changedPaths.slice(0, MAX_PROBLEM_PATHS) } : {}),
    });
  }
  return problems;
}
