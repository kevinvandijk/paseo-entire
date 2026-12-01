import path from "node:path";
import type { ActivityFs } from "./fs";
import { readJsonlHead } from "./fs";
import { asNumber, asRecord, asString, parseTime, type JsonRecord } from "./json";
import {
  SUMMARY_DONE,
  SUMMARY_STARTING,
  SUMMARY_STOPPED,
  SUMMARY_THINKING,
  SUMMARY_WRITING,
  oneLine,
  summarizeCodexCall,
  summarizeCodexCommand,
} from "./summary";
import type { TranscriptParser, TranscriptSnapshot } from "./types";

/**
 * Codex rollout files: `<codex home>/sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`.
 * Records are `{ timestamp, type, payload }` with types `session_meta`, `turn_context`,
 * `response_item` and `event_msg` (plus others that are skipped).
 */

const ROLLOUT_NAME = /^rollout-(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(.+)\.jsonl$/;

export interface RolloutName {
  /**
   * The local start time in the file name, read as if it were UTC. The writer's time zone (and,
   * in a repeated daylight saving hour, its offset) is unknown, so this is only good for a wide
   * prefilter; the session metadata has the exact start.
   */
  wallClockMs: number;
  threadId: string;
}

export function parseRolloutName(name: string): RolloutName | undefined {
  const match = ROLLOUT_NAME.exec(name);
  if (!match) return undefined;
  const [, year, month, day, hours, minutes, seconds, threadId] = match;
  const wallClockMs = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hours),
    Number(minutes),
    Number(seconds),
  );
  return Number.isFinite(wallClockMs) && threadId ? { wallClockMs, threadId } : undefined;
}

/** Local time anywhere is within this of UTC (UTC-12 to UTC+14), with room for daylight saving. */
export const WALL_CLOCK_SLACK_MS = 15 * 60 * 60 * 1000;

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/** The directory a Codex process in this process's time zone writes a rollout started at `timeMs` to. */
export function codexDayDirectory(codexHome: string, timeMs: number): string {
  const date = new Date(timeMs);
  return path.join(
    codexHome,
    "sessions",
    String(date.getFullYear()),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  );
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The day directories that can hold rollouts started at any of `timesMs`, whatever time zone the
 * Codex process ran in: its local date is the UTC date, the day before or the day after.
 */
export function codexDayDirectories(codexHome: string, timesMs: readonly number[]): string[] {
  const directories = new Set<string>();
  for (const time of timesMs) {
    for (const shift of [-DAY_MS, 0, DAY_MS]) {
      const date = new Date(time + shift);
      directories.add(
        path.join(
          codexHome,
          "sessions",
          String(date.getUTCFullYear()),
          pad(date.getUTCMonth() + 1),
          pad(date.getUTCDate()),
        ),
      );
    }
  }
  return [...directories];
}

export interface CodexRolloutHead {
  threadId?: string;
  cwd?: string;
  startedAtMs?: number;
  originator?: string;
  source?: string;
  commit?: string;
  model?: string;
}

export const CODEX_HEAD_BYTES = 1024 * 1024;

/** The rollout's `session_meta` (and first `turn_context` model when it is within the head). */
export async function readCodexRolloutHead(
  fs: ActivityFs,
  filePath: string,
): Promise<{ head?: CodexRolloutHead; final: boolean; failed?: boolean }> {
  const read = await readJsonlHead(fs, filePath, CODEX_HEAD_BYTES);
  // A failed read says nothing about the file: the caller reads it again.
  if (!read) return { final: false, failed: true };
  let head: CodexRolloutHead | undefined;
  for (const value of read.records) {
    const record = asRecord(value);
    const payload = asRecord(record?.payload);
    if (!record || !payload) continue;
    if (record.type === "session_meta" && !head) {
      const git = asRecord(payload.git);
      head = {
        threadId: asString(payload.id),
        cwd: asString(payload.cwd),
        startedAtMs: parseTime(payload.timestamp) ?? parseTime(record.timestamp),
        originator: asString(payload.originator),
        source: asString(payload.source),
        commit: asString(git?.commit_hash),
      };
    } else if (record.type === "turn_context" && head) {
      head.model ??= asString(payload.model);
      break;
    }
  }
  if (head) {
    // Wait a little for the model when the head may still grow; it helps tell reviewers apart.
    const final = head.model !== undefined || read.truncated || read.records.length > 20;
    return { head, final };
  }
  return { final: read.truncated || read.records.length > 20 };
}

/** Rollouts started by `codex exec`, which is how Entire starts a Codex reviewer. */
export function isExecRollout(head: CodexRolloutHead): boolean {
  return head.originator === "codex_exec" || head.source === "exec";
}

export class CodexRolloutParser implements TranscriptParser {
  private recognized = false;
  private summary: string | undefined;
  private updatedAtMs: number | undefined;
  private turns = 0;
  private toolCalls = 0;
  private lastTotalTokens = -1;
  private inputTokens: number | undefined;
  private outputTokens: number | undefined;
  private model: string | undefined;
  private ended = false;
  private endedAtMs: number | undefined;

  constructor(private readonly checkout: string) {}

  reset(): void {
    this.recognized = false;
    this.summary = undefined;
    this.updatedAtMs = undefined;
    this.turns = 0;
    this.toolCalls = 0;
    this.lastTotalTokens = -1;
    this.inputTokens = undefined;
    this.outputTokens = undefined;
    this.model = undefined;
    this.ended = false;
    this.endedAtMs = undefined;
  }

  private setSummary(summary: string, time: number): void {
    this.summary = summary;
    this.updatedAtMs = time;
  }

  consume(value: unknown, fallbackTimeMs: number): void {
    const record = asRecord(value);
    const payload = asRecord(record?.payload);
    if (!record || !payload) return;
    const time = parseTime(record.timestamp) ?? fallbackTimeMs;
    switch (record.type) {
      case "session_meta":
        this.recognized = true;
        if (this.summary === undefined) this.setSummary(SUMMARY_STARTING, time);
        break;
      case "turn_context":
        this.recognized = true;
        this.model = asString(payload.model) ?? this.model;
        break;
      case "response_item":
        this.recognized = true;
        this.onResponseItem(payload, time);
        break;
      case "event_msg":
        this.recognized = true;
        this.onEvent(payload, time);
        break;
      default:
        break;
    }
  }

  private onResponseItem(payload: JsonRecord, time: number): void {
    const type = asString(payload.type) ?? "";
    if (type === "reasoning") {
      this.setSummary(SUMMARY_THINKING, time);
    } else if (type === "message") {
      // Commentary between tool calls keeps the current summary.
      if (payload.role === "assistant" && payload.phase !== "commentary") {
        this.setSummary(SUMMARY_WRITING, time);
      }
    } else if (type.endsWith("_call")) {
      this.toolCalls += 1;
      this.setSummary(summarizeCodexCall(payload), time);
    }
  }

  private onEvent(payload: JsonRecord, time: number): void {
    switch (payload.type) {
      case "task_started":
        // A new task: whatever the last one ended with ("Done", "Stopped") no longer holds.
        this.ended = false;
        this.endedAtMs = undefined;
        this.setSummary(SUMMARY_STARTING, time);
        break;
      case "token_count": {
        const total = asRecord(asRecord(payload.info)?.total_token_usage);
        if (!total) break;
        const input = asNumber(total.input_tokens);
        const output = asNumber(total.output_tokens);
        if (input !== undefined) this.inputTokens = input;
        if (output !== undefined) this.outputTokens = output;
        // Codex repeats the same totals (rate limit updates); a model response raises them.
        const sum = asNumber(total.total_tokens) ?? (input ?? 0) + (output ?? 0);
        if (sum > this.lastTotalTokens) {
          if (this.lastTotalTokens >= 0 || sum > 0) this.turns += 1;
          this.lastTotalTokens = sum;
        }
        break;
      }
      case "item_completed": {
        const item = asRecord(payload.item);
        if (item) this.onCompletedItem(item, time);
        break;
      }
      case "exec_command_begin":
        this.setSummary(summarizeCodexCommand(payload, this.checkout), time);
        break;
      case "task_complete":
        this.ended = true;
        this.endedAtMs = time;
        this.setSummary(SUMMARY_DONE, time);
        break;
      case "turn_aborted":
        this.ended = true;
        this.endedAtMs = time;
        this.setSummary(SUMMARY_STOPPED, time);
        break;
      default:
        break;
    }
  }

  private onCompletedItem(item: JsonRecord, time: number): void {
    switch (item.type) {
      case "CommandExecution":
        this.setSummary(summarizeCodexCommand(item, this.checkout), time);
        break;
      case "McpToolCall": {
        const server = asString(item.server);
        const tool = asString(item.tool);
        if (tool) this.setSummary(oneLine(server ? `${server}: ${tool}` : tool), time);
        break;
      }
      case "FileChange":
        this.setSummary("Editing files", time);
        break;
      default:
        break;
    }
  }

  snapshot(): TranscriptSnapshot {
    return {
      recognized: this.recognized,
      summary: this.summary,
      updatedAtMs: this.updatedAtMs,
      turns: this.turns,
      toolCalls: this.toolCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      model: this.model,
      ended: this.ended,
      endedAtMs: this.endedAtMs,
    };
  }
}
