import {
  activityLabel,
  agentLabel,
  judgeSummaryText,
  reviewerLabel,
  reviewerRowState,
  truncate,
  verdictDisplay,
} from "../shared/review-format";
import { isTerminalPhase, type RunState } from "../shared/run-state";
import {
  TIMELINE_LIMITS,
  TIMELINE_ROW_BUDGET_BYTES,
  TIMELINE_ROW_KIND,
  TIMELINE_ROW_VERSION,
  type TimelineRow,
  timelineRowId,
} from "../shared/timeline-row";

/** The bytes a row takes once serialized, which is what Paseo's 64 KiB cap counts. */
export function rowBytes(row: TimelineRow): number {
  return Buffer.byteLength(JSON.stringify(row), "utf8");
}

/** Identities longer than this are cut; the engine's own ids are far shorter. */
export const MAX_IDENTITY_LENGTH = 200;

/** A timestamp as a canonical ISO string (24 characters), or undefined when it is not one. */
export function normalizeTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

function identity(value: string): string {
  return value.length <= MAX_IDENTITY_LENGTH ? value : value.slice(0, MAX_IDENTITY_LENGTH);
}

/** A run as its timeline row: a small, bounded projection, never outputs or gate JSON. */
export function projectRun(run: RunState, updatedAt: string): TimelineRow {
  const terminal = isTerminalPhase(run.phase);
  const verdict = run.verdict || run.judgeSummary ? verdictDisplay(run.verdict) : undefined;
  const endedAt = normalizeTime(run.endedAt);
  const row: TimelineRow = {
    runId: identity(run.id),
    workspaceId: identity(run.workspaceId),
    phase: run.phase === "checking" ? "starting" : run.phase,
    startedAt: normalizeTime(run.startedAt) ?? normalizeTime(run.createdAt) ?? new Date(0).toISOString(),
    ...(endedAt ? { endedAt } : {}),
    updatedAt: normalizeTime(updatedAt) ?? updatedAt.slice(0, 40),
    reviewers: run.reviewers.slice(0, TIMELINE_LIMITS.reviewers).map((reviewer) => {
      const shown = reviewer.verdict ? verdictDisplay(reviewer.verdict) : undefined;
      const activity = reviewer.status === "running" && reviewer.activity ? activityLabel(reviewer.activity.summary) : undefined;
      return {
        label: truncate(reviewerLabel(reviewer), TIMELINE_LIMITS.label),
        state: reviewerRowState(reviewer),
        ...(activity ? { activity: truncate(activity, TIMELINE_LIMITS.activity) } : {}),
        ...(shown ? { verdict: truncate(shown.value, TIMELINE_LIMITS.verdict), tone: shown.tone } : {}),
        ...(reviewer.findings ? { findings: reviewer.findings.total } : {}),
        ...(normalizeTime(reviewer.startedAt) ? { startedAt: normalizeTime(reviewer.startedAt) } : {}),
        ...(normalizeTime(reviewer.endedAt) ? { endedAt: normalizeTime(reviewer.endedAt) } : {}),
      };
    }),
    ...(run.judge
      ? {
          judge: {
            label: truncate(agentLabel(run.judge.agent, run.judge.model), TIMELINE_LIMITS.label),
            state: run.judge.endedAt || terminal ? "done" : run.judge.startedAt ? "running" : "waiting",
          },
        }
      : {}),
    ...(terminal && verdict
      ? {
          verdict: {
            value: truncate(verdict.value, TIMELINE_LIMITS.verdict),
            tone: verdict.tone,
            ...(run.judgeSummary && judgeSummaryText(run.judgeSummary)
              ? { summary: truncate(judgeSummaryText(run.judgeSummary), TIMELINE_LIMITS.summary) }
              : {}),
          },
        }
      : {}),
    ...(run.findings ? { findingsCount: run.findings.total } : {}),
    ...(run.problems.length > 0
      ? {
          problemsCount: run.problems.length,
          problems: run.problems.slice(0, TIMELINE_LIMITS.problems).map((problem) => truncate(problem.title, TIMELINE_LIMITS.problem)),
        }
      : {}),
    ...(run.exitCode !== undefined ? { exitCode: run.exitCode } : {}),
    ...(run.failure ? { failure: truncate(run.failure, TIMELINE_LIMITS.failure) } : {}),
  };
  return fitToBudget(row);
}

/** Drops detail, least useful first, until the row fits the budget (only reachable with long multi-byte text). */
export function fitToBudget(row: TimelineRow, budget = TIMELINE_ROW_BUDGET_BYTES): TimelineRow {
  let fitted: TimelineRow = row;
  const steps: ((current: TimelineRow) => TimelineRow)[] = [
    (current) => ({ ...current, reviewers: current.reviewers?.map(({ activity: _activity, ...rest }) => rest) }),
    (current) => (current.verdict?.summary ? { ...current, verdict: { ...current.verdict, summary: truncate(current.verdict.summary, 160) } } : current),
    (current) => {
      const { problems: _problems, ...rest } = current;
      return rest;
    },
    (current) => (current.failure ? { ...current, failure: truncate(current.failure, 80) } : current),
    (current) => ({ ...current, reviewers: current.reviewers?.map((reviewer) => ({ ...reviewer, label: truncate(reviewer.label, 40) })) }),
    (current) => ({ ...current, reviewers: current.reviewers?.slice(0, 4) }),
    (current) => {
      if (!current.verdict) return current;
      const { summary: _summary, ...verdict } = current.verdict;
      return { ...current, verdict };
    },
  ];
  for (const step of steps) {
    if (rowBytes(fitted) <= budget) return fitted;
    fitted = step(fitted);
  }
  return rowBytes(fitted) <= budget ? fitted : minimalRow(fitted);
}

/** The last resort: identity, phase and times only, which always fits. */
export function minimalRow(row: TimelineRow): TimelineRow {
  return {
    runId: identity(row.runId),
    workspaceId: identity(row.workspaceId),
    phase: row.phase.slice(0, 40),
    startedAt: normalizeTime(row.startedAt) ?? new Date(0).toISOString(),
    ...(normalizeTime(row.endedAt) ? { endedAt: normalizeTime(row.endedAt) } : {}),
    ...(normalizeTime(row.updatedAt) ? { updatedAt: normalizeTime(row.updatedAt) } : {}),
  };
}

export interface TimelinePublisherDependencies {
  getRun(runId: string): RunState | undefined;
  /** Appends (or replaces, same id) the row in the agent's timeline. Rejects when the host cannot. */
  append(agentId: string, item: { id: string; kind: string; version: number; data: TimelineRow }): Promise<void>;
  now(): number;
  /** How often runs are checked for changes; 0 disables the timer (tests call `tick()`). */
  intervalMs?: number;
}

/** Re-append on any change of phase or reviewer state; activity text at most this often. */
export const ACTIVITY_INTERVAL_MS = 5_000;
/** While a run is active, append at least this often so the row shows it is alive. */
export const HEARTBEAT_INTERVAL_MS = 30_000;
const MAX_FAILURES = 5;

interface TrackedRun {
  agentId: string;
  structure?: string;
  activity?: string;
  publishedAtMs?: number;
  failures: number;
}

/** Keeps each plugin run's row in the timeline of the agent that started it up to date. */
export class TimelinePublisher {
  private readonly tracked = new Map<string, TrackedRun>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  private disposed = false;

  constructor(private readonly deps: TimelinePublisherDependencies) {}

  /** Starts following a run and appends its first row. `unavailable` when the host refused it. */
  async track(run: RunState): Promise<"appended" | "unavailable" | "none"> {
    if (!run.startingAgentId || this.disposed) return "none";
    const tracked: TrackedRun = { agentId: run.startingAgentId, failures: 0 };
    this.tracked.set(run.id, tracked);
    const ok = await this.publish(run.id, tracked, run);
    if (!ok) {
      this.tracked.delete(run.id);
      return "unavailable";
    }
    if (isTerminalPhase(run.phase)) this.tracked.delete(run.id);
    this.schedule();
    return "appended";
  }

  /** One pass: append rows whose run changed, and heartbeats. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const [runId, tracked] of [...this.tracked]) {
        const run = this.deps.getRun(runId);
        if (!run) {
          this.tracked.delete(runId);
          continue;
        }
        const ok = await this.publish(runId, tracked, run, true);
        // A finished run's row is final once published: the phase is part of what triggers it.
        if (ok ? isTerminalPhase(run.phase) : tracked.failures >= MAX_FAILURES) this.tracked.delete(runId);
      }
    } finally {
      this.ticking = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.tracked.clear();
  }

  get size(): number {
    return this.tracked.size;
  }

  private async publish(runId: string, tracked: TrackedRun, run: RunState, onlyIfDue = false): Promise<boolean> {
    const nowMs = this.deps.now();
    const row = fitToBudget(projectRun(run, new Date(nowMs).toISOString()));
    const structure = JSON.stringify({
      ...row,
      updatedAt: undefined,
      reviewers: row.reviewers?.map(({ activity: _activity, ...rest }) => rest),
    });
    const activity = JSON.stringify(row.reviewers?.map((reviewer) => reviewer.activity ?? null) ?? []);
    if (onlyIfDue) {
      const since = tracked.publishedAtMs === undefined ? Infinity : nowMs - tracked.publishedAtMs;
      const due =
        structure !== tracked.structure ||
        (activity !== tracked.activity && since >= ACTIVITY_INTERVAL_MS) ||
        (!isTerminalPhase(run.phase) && since >= HEARTBEAT_INTERVAL_MS);
      if (!due) return true;
    }
    try {
      await this.deps.append(tracked.agentId, {
        id: timelineRowId(runId),
        kind: TIMELINE_ROW_KIND,
        version: TIMELINE_ROW_VERSION,
        data: row,
      });
    } catch (error) {
      tracked.failures += 1;
      console.error("Updating the review's timeline row failed", error);
      return false;
    }
    tracked.failures = 0;
    tracked.structure = structure;
    tracked.activity = activity;
    tracked.publishedAtMs = nowMs;
    return true;
  }

  private schedule(): void {
    const interval = this.deps.intervalMs ?? 1_000;
    if (this.disposed || interval <= 0 || this.timer || this.tracked.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().finally(() => this.schedule());
    }, interval);
  }
}
