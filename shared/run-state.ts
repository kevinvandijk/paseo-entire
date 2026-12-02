import { z } from "zod";

/**
 * The state of one review run, as the daemon side tracks it and the UI shows it. A run is either
 * started by the plugin or detected after something else (an agent, a terminal) started it.
 */

const timestampSchema = z.iso.datetime({ offset: true });

export const runPhaseSchema = z.enum([
  /** Checks before the run (Entire found, hooks, Codex trust). */
  "checking",
  /** The review command is starting. */
  "starting",
  /** Reviewers are running. */
  "reviewing",
  /** All reviewers finished; the judge is consolidating a verdict. */
  "judging",
  /**
   * Entire produced its result; the configured command is still exiting, or the plugin reads
   * Entire's records and runs the status command.
   */
  "finishing",
  /** The user asked to stop; the processes are being ended. */
  "stopping",
  /** Entire produced a result (summary printed or manifest written), whatever the exit code. */
  "done",
  /** No review result: the command did not start, or ended before Entire produced one. */
  "failed",
  "stopped",
]);
export type RunPhase = z.infer<typeof runPhaseSchema>;

export const TERMINAL_RUN_PHASES: readonly RunPhase[] = ["done", "failed", "stopped"];

export function isTerminalPhase(phase: RunPhase): boolean {
  return TERMINAL_RUN_PHASES.includes(phase);
}

/** `plugin`: started from Paseo by this plugin. `external`: detected, started outside the plugin. */
export const runOriginSchema = z.enum(["plugin", "external"]);
export type RunOrigin = z.infer<typeof runOriginSchema>;

export const reviewerStatusSchema = z.enum([
  "pending",
  "running",
  /** The reviewer's process ended; Entire has not reported its result yet. */
  "finished",
  "succeeded",
  "failed",
  "cancelled",
  /** Still running when the person stopped the review; Stop ended it. */
  "stopped",
  "unknown",
]);
export type ReviewerStatus = z.infer<typeof reviewerStatusSchema>;

/** Findings counted from review output lines such as `- [low] src/a.ts:12: …`. */
export const findingCountsSchema = z.object({
  total: z.number().int().nonnegative(),
  bySeverity: z.record(z.string(), z.number().int().nonnegative()),
});
export type FindingCounts = z.infer<typeof findingCountsSchema>;

export const reviewerActivitySchema = z.object({
  /** One line describing what the reviewer is doing now, such as its latest tool call. */
  summary: z.string(),
  updatedAt: timestampSchema,
  turns: z.number().int().nonnegative().optional(),
  toolCalls: z.number().int().nonnegative().optional(),
  inputTokens: z.number().int().nonnegative().optional(),
  outputTokens: z.number().int().nonnegative().optional(),
});
export type ReviewerActivity = z.infer<typeof reviewerActivitySchema>;

export const reviewerSchema = z.object({
  /** Stable within the run, for example Entire's slot label. */
  key: z.string().min(1),
  /** Entire's agent name, for example `claude-code` or `codex`. */
  agent: z.string().min(1),
  model: z.string().optional(),
  /** Entire's label for the reviewer slot. */
  label: z.string().optional(),
  status: reviewerStatusSchema,
  /** The reviewer's agent session id, when it is known. */
  sessionId: z.string().optional(),
  pid: z.number().int().positive().optional(),
  /** The reviewer's own verdict line, such as `approve`, when it can be read. */
  verdict: z.string().optional(),
  startedAt: timestampSchema.optional(),
  endedAt: timestampSchema.optional(),
  activity: reviewerActivitySchema.optional(),
  /** Whether Entire recorded this reviewer in its run manifest. Unknown until the run ends. */
  inManifest: z.boolean().optional(),
  findings: findingCountsSchema.optional(),
});
export type Reviewer = z.infer<typeof reviewerSchema>;

export const reviewerCountsSchema = z.object({
  done: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});
export type ReviewerCounts = z.infer<typeof reviewerCountsSchema>;

/** `blocker` prevents a start; `warning` and `info` are shown but do not. */
export const checkLevelSchema = z.enum(["ok", "info", "warning", "blocker"]);
export type CheckLevel = z.infer<typeof checkLevelSchema>;

export const checkResultSchema = z.object({
  /** Stable identifier, such as `entire-missing` or `codex-trust-missing`. */
  id: z.string().min(1),
  level: checkLevelSchema,
  title: z.string(),
  detail: z.string().optional(),
  /** A command the user can copy, for example `cd '/path' && codex`. */
  command: z.string().optional(),
  action: z.enum(["open-settings", "install-entire"]).optional(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export const runProblemSchema = z.object({
  /** Stable identifier, such as `reviewer-unrecorded` or `checkout-changed`. */
  code: z.string().min(1),
  severity: z.enum(["error", "warning", "info"]),
  title: z.string(),
  detail: z.string().optional(),
  /** A command the user can copy. */
  command: z.string().optional(),
  /** Affected paths, at most 50. */
  paths: z.array(z.string()).max(50).optional(),
  /** The reviewer the problem concerns, if any. */
  reviewerKey: z.string().optional(),
});
export type RunProblem = z.infer<typeof runProblemSchema>;

/** How long the status command may run before it is stopped and its result is `timeout`. */
export const STATUS_TIMEOUT_MS = 30_000;

export const gateStateSchema = z.object({
  /**
   * The status command's last result: `ok` printed JSON (its exit code may still be non-zero),
   * `not-json` exited 0 without JSON, `failed` did not start or failed without JSON.
   */
  state: z.enum(["ok", "failed", "not-json", "timeout"]).optional(),
  checkedAt: timestampSchema.optional(),
  /** The status command's JSON output, shown as is. */
  json: z.json().optional(),
  exitCode: z.number().int().nullable().optional(),
  /** Output or error text when there is no JSON, capped. */
  output: z.string().optional(),
  /** Whether the configured "round running" marker file exists. */
  roundRunning: z.boolean().optional(),
});
export type GateState = z.infer<typeof gateStateSchema>;

/** From Entire's header: `Reviewing <branch> vs <base>: 3 commits, 7 files changed, 2 uncommitted`. */
export const reviewScopeSchema = z.object({
  branch: z.string(),
  base: z.string(),
  commits: z.number().int().nonnegative().optional(),
  filesChanged: z.number().int().nonnegative().optional(),
  uncommitted: z.number().int().nonnegative().optional(),
});
export type ReviewScope = z.infer<typeof reviewScopeSchema>;

export const runStateSchema = z.object({
  id: z.string().min(1),
  workspaceId: z.string().min(1),
  /** The repository key: its main checkout path. */
  repoKey: z.string().min(1),
  /** The directory the command runs in (the workspace's checkout). */
  cwd: z.string().min(1),
  /** The command as started (or as detected for external runs). */
  command: z.array(z.string()),
  origin: runOriginSchema,
  phase: runPhaseSchema,
  createdAt: timestampSchema,
  startedAt: timestampSchema.optional(),
  endedAt: timestampSchema.optional(),
  updatedAt: timestampSchema,
  /** The agent that started the review, which receives the timeline row. */
  startingAgentId: z.string().optional(),
  extraPrompt: z.string().optional(),
  pid: z.number().int().positive().optional(),
  /** What the run is doing within its phase, such as `Running scripts/review-gate status`. */
  subStep: z.string().optional(),
  /** Set once the user asked to stop. */
  stopRequested: z.boolean().optional(),
  scope: reviewScopeSchema.optional(),
  checks: z.array(checkResultSchema).default([]),
  reviewers: z.array(reviewerSchema).default([]),
  reviewerCounts: reviewerCountsSchema.optional(),
  judge: z
    .object({
      agent: z.string().optional(),
      model: z.string().optional(),
      startedAt: timestampSchema.optional(),
      endedAt: timestampSchema.optional(),
    })
    .optional(),
  /** The judge's verdict line, such as `approve`, when it can be read. */
  verdict: z.string().optional(),
  judgeSummary: z.string().optional(),
  /** Handle for `entire review --findings '<handle>'`. */
  findingsHandle: z.string().optional(),
  /** Findings of all reviewers together. */
  findings: findingCountsSchema.optional(),
  /** Notes Entire printed on stderr, such as profile fields it did not apply. */
  stderrNotes: z.array(z.string()).default([]),
  /** The last part of the command's output. */
  outputTail: z.string().optional(),
  gate: gateStateSchema.optional(),
  problems: z.array(runProblemSchema).default([]),
  /** Null when the process ended by a signal or its exit code is not observable. */
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().optional(),
  /** Why a failed run produced no result. */
  failure: z.string().optional(),
});
export type RunState = z.output<typeof runStateSchema>;
export type RunStateInput = z.input<typeof runStateSchema>;
