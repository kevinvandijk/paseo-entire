import type { ReviewerActivity } from "../../shared/run-state";

/**
 * The seam to live reviewer activity (built separately under `server/activity/`). The engine
 * creates one tracker per run once it has seen the run's reviewer processes, polls it on its own
 * cadence while the reviewers run, and merges the results into each reviewer. The default does
 * nothing. The shapes mirror the activity tracker's own options and results.
 */

export interface ReviewerProcessInfo {
  /** The reviewer's key in the run state. */
  key: string;
  /** Entire's agent id, such as `claude-code` or `codex`. */
  agent: string;
  pid?: number;
  /**
   * Every pid in the reviewer's process tree. Entire records the native Codex child as the
   * session owner, not the node launcher.
   */
  descendantPids?: number[];
  /** ISO time the process started (about a second of precision). */
  startedAt: string;
  model?: string;
}

export interface ActivityTrackerOptions {
  /** The checkout the review runs in. */
  checkout: string;
  gitCommonDir: string;
  /** ISO time the review command started. */
  runStartedAt: string;
  /** Called on every poll, so reviewers found later are picked up. */
  reviewers: ReviewerProcessInfo[] | (() => ReviewerProcessInfo[]);
  /** HEAD recorded before the launch. */
  headCommit?: string | (() => Promise<string | undefined>);
}

export interface ReviewerActivityResult {
  linkedBy: "entire-session" | "heuristic" | "none";
  sessionId?: string;
  transcriptPath?: string;
  model?: string;
  activity?: ReviewerActivity;
  ended?: boolean;
  endedAt?: string;
}

export interface ActivityTracker {
  /** Results by reviewer key. Never rejects; overlapping calls share one result. */
  poll(): Promise<ReadonlyMap<string, ReviewerActivityResult>>;
  close(): void;
}

export type ActivityTrackerFactory = (options: ActivityTrackerOptions) => ActivityTracker;

export const noActivityTracker: ActivityTrackerFactory = () => ({
  poll: async () => new Map(),
  close: () => {},
});
