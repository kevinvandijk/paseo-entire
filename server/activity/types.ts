import type { ReviewerActivity } from "../../shared/run-state";
import type { ActivityFs } from "./fs";

/** Entire's agent name for a reviewer. Other agents are linked only through Entire's records. */
export type ReviewerAgent = "claude-code" | "codex" | (string & {});

/** A reviewer process the run engine found. */
export interface ReviewerProcessInfo {
  /** The reviewer's key in the run state. */
  key: string;
  agent: ReviewerAgent;
  pid?: number;
  /**
   * Processes started by the reviewer's process. Entire records the agent's own process as the
   * session owner, which for `codex` is the native child of the `codex` Node.js launcher.
   */
  descendantPids?: readonly number[];
  /** When the process started (ISO timestamp, epoch milliseconds or a Date). */
  startedAt: string | number | Date;
  /** The model from the reviewer's command line, when known. */
  model?: string;
}

/**
 * How a reviewer's session was found.
 * - `entire-session`: Entire's session state for this checkout (owner pid, or agent and start time).
 * - `heuristic`: a session file whose directory, commit and start time match the reviewer.
 * - `none`: not found (yet).
 */
export type ActivityLinkSource = "entire-session" | "heuristic" | "none";

export interface ReviewerActivityResult {
  linkedBy: ActivityLinkSource;
  sessionId?: string;
  transcriptPath?: string;
  /** The model the session reports, when it does. */
  model?: string;
  /**
   * What the reviewer is doing. Undefined while nothing is known yet or when the session file's
   * format is not recognized. `turns` counts model responses; token counts include cached input.
   */
  activity?: ReviewerActivity;
  /** Whether the session reported that it finished. Unset while the reviewer is not linked. */
  ended?: boolean;
  endedAt?: string;
}

export interface ActivityTrackerOptions {
  /** The workspace's checkout: where the review command and its reviewers run. */
  checkout: string;
  /** The repository's common git directory (Entire keeps its session state there). */
  gitCommonDir: string;
  /** When the review command started. Sessions that started well before it are ignored. */
  runStartedAt: string | number | Date;
  /** The reviewers found so far: a list, or a function the tracker calls on every poll. */
  reviewers: readonly ReviewerProcessInfo[] | (() => readonly ReviewerProcessInfo[]);
  /**
   * The commit under review, used to match Codex session files. Defaults to the checkout's `HEAD`,
   * read once when first needed.
   */
  headCommit?: string | (() => Promise<string | undefined>);
  /** Defaults to the user's home directory. */
  homeDir?: string;
  /** Defaults to `$CLAUDE_CONFIG_DIR`, else `<home>/.claude`. */
  claudeHome?: string;
  /** Defaults to `$CODEX_HOME`, else `<home>/.codex`. */
  codexHome?: string;
  /** Epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  fs?: ActivityFs;
  /** How to read Entire's owner start fingerprint; defaults to this process's platform. */
  platform?: NodeJS.Platform;
  /**
   * Lists Entire's sessions (`entire session list --json` output) when the session state
   * directory is missing. `false` turns the fallback off.
   */
  entireSessionList?: (() => Promise<unknown>) | false;
}

export interface ActivityTracker {
  /** Reads what changed since the last poll. Calls made while one runs share its result. */
  poll(): Promise<Map<string, ReviewerActivityResult>>;
  /** Stops tracking; later polls resolve to an empty map. */
  close(): void;
}

/** What a transcript parser has gathered so far. */
export interface TranscriptSnapshot {
  /** Whether any record had a shape the parser knows. */
  recognized: boolean;
  summary?: string;
  updatedAtMs?: number;
  turns: number;
  toolCalls: number;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  ended: boolean;
  endedAtMs?: number;
}

export interface TranscriptParser {
  /** One record; `fallbackTimeMs` is used when the record has no timestamp. */
  consume(record: unknown, fallbackTimeMs: number): void;
  reset(): void;
  snapshot(): TranscriptSnapshot;
}
