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
  /** The command is writing its results (manifest, gate state, checks after the run). */
  "finishing",
  "done",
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
  "succeeded",
  "failed",
  "cancelled",
  "unknown",
]);
export type ReviewerStatus = z.infer<typeof reviewerStatusSchema>;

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
});
export type Reviewer = z.infer<typeof reviewerSchema>;

export const reviewerCountsSchema = z.object({
  done: z.number().int().nonnegative(),
  succeeded: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
});
export type ReviewerCounts = z.infer<typeof reviewerCountsSchema>;

export const checkStatusSchema = z.enum(["pass", "warn", "fail", "skip"]);
export type CheckStatus = z.infer<typeof checkStatusSchema>;

export const checkResultSchema = z.object({
  /** Stable identifier, for example `entire-installed`. */
  id: z.string().min(1),
  title: z.string(),
  status: checkStatusSchema,
  detail: z.string().optional(),
  /** What the user can do about a warning or failure. */
  fix: z.string().optional(),
});
export type CheckResult = z.infer<typeof checkResultSchema>;

export const runProblemSchema = z.object({
  severity: z.enum(["error", "warning", "info"]),
  /** Stable identifier, for example `reviewer-missing-from-manifest`. */
  code: z.string().min(1),
  message: z.string(),
  /** The reviewer the problem concerns, if any. */
  reviewerKey: z.string().optional(),
});
export type RunProblem = z.infer<typeof runProblemSchema>;

export const gateStateSchema = z.object({
  /** The status command's JSON output, shown as is. */
  status: z.json().optional(),
  statusCheckedAt: timestampSchema.optional(),
  statusError: z.string().optional(),
  /** Whether the configured "round running" marker file exists. */
  roundRunning: z.boolean().optional(),
});
export type GateState = z.infer<typeof gateStateSchema>;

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
  checks: z.array(checkResultSchema).default([]),
  reviewers: z.array(reviewerSchema).default([]),
  reviewerCounts: reviewerCountsSchema.optional(),
  judge: z.object({ agent: z.string().optional(), model: z.string().optional() }).optional(),
  /** The judge's verdict line, such as `approve`, when it can be read. */
  verdict: z.string().optional(),
  judgeSummary: z.string().optional(),
  /** Handle for `entire review --findings '<handle>'`. */
  findingsHandle: z.string().optional(),
  /** Notes Entire printed on stderr, such as profile fields it did not apply. */
  stderrNotes: z.array(z.string()).default([]),
  /** The last part of the command's output. */
  outputTail: z.string().optional(),
  gate: gateStateSchema.optional(),
  problems: z.array(runProblemSchema).default([]),
  /** Null when the process ended by a signal or its exit code is not observable. */
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().optional(),
});
export type RunState = z.output<typeof runStateSchema>;
export type RunStateInput = z.input<typeof runStateSchema>;
