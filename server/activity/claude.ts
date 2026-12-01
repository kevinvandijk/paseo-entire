import path from "node:path";
import type { ActivityFs } from "./fs";
import { readJsonlHead } from "./fs";
import { asArray, asNumber, asRecord, asString, parseTime, type JsonRecord } from "./json";
import {
  SUMMARY_STARTING,
  SUMMARY_THINKING,
  SUMMARY_WRITING,
  summarizeClaudeTool,
} from "./summary";
import type { TranscriptParser, TranscriptSnapshot } from "./types";

/**
 * Claude Code transcripts: `<claude home>/projects/<encoded cwd>/<session id>.jsonl`, one record
 * per line. Only `assistant` and `user` records matter here; the many bookkeeping records
 * (attachments, snapshots, queue operations, cost state, ...) are skipped.
 */

/** The judge runs in a temporary `entire-textgen-*` directory; its project folders are not reviewers. */
export const JUDGE_DIRECTORY_PATTERN = /entire-textgen/;

/** Claude Code names a project folder after its cwd with every non-alphanumeric character as `-`. */
export function encodeClaudeProjectName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, "-");
}

/** Long encoded names are cut and suffixed by Claude Code; match them by this prefix. */
const MAX_PROJECT_NAME_LENGTH = 200;

/** The project folders that may hold transcripts for sessions started in `cwds`. */
export async function claudeProjectDirectories(
  fs: ActivityFs,
  claudeHome: string,
  cwds: readonly string[],
): Promise<string[]> {
  const projects = path.join(claudeHome, "projects");
  const names = new Set<string>();
  let listing: string[] | undefined;
  for (const cwd of cwds) {
    const encoded = encodeClaudeProjectName(cwd);
    if (encoded.length <= MAX_PROJECT_NAME_LENGTH) {
      names.add(encoded);
      continue;
    }
    listing ??= (await fs.readdir(projects)) ?? [];
    const prefix = encoded.slice(0, MAX_PROJECT_NAME_LENGTH);
    for (const name of listing) if (name.startsWith(prefix)) names.add(name);
  }
  return [...names]
    .filter((name) => !JUDGE_DIRECTORY_PATTERN.test(name))
    .map((name) => path.join(projects, name));
}

export interface ClaudeTranscriptHead {
  sessionId?: string;
  cwd?: string;
  /** The earliest timestamp among the first records. */
  startedAtMs?: number;
  entrypoint?: string;
  model?: string;
}

export const CLAUDE_HEAD_BYTES = 512 * 1024;
/** The first model response usually comes after a few dozen bookkeeping records. */
const HEAD_RECORDS = 80;

/**
 * The start of a transcript: where and when the session started, and its model once the first
 * response is in. `final` is false while the file may still add what is missing.
 */
export async function readClaudeTranscriptHead(
  fs: ActivityFs,
  filePath: string,
): Promise<{ head?: ClaudeTranscriptHead; final: boolean; failed?: boolean }> {
  const read = await readJsonlHead(fs, filePath, CLAUDE_HEAD_BYTES);
  // A failed read says nothing about the file: the caller reads it again.
  if (!read) return { final: false, failed: true };
  const head: ClaudeTranscriptHead = {};
  const records = read.records.slice(0, HEAD_RECORDS);
  for (const value of records) {
    const record = asRecord(value);
    if (!record) continue;
    head.sessionId ??= asString(record.sessionId);
    head.cwd ??= asString(record.cwd);
    head.entrypoint ??= asString(record.entrypoint);
    const time = parseTime(record.timestamp);
    if (time !== undefined && (head.startedAtMs === undefined || time < head.startedAtMs)) {
      head.startedAtMs = time;
    }
    const model = asString(asRecord(record.message)?.model);
    if (record.type === "assistant" && model && model !== "<synthetic>") {
      head.model = model;
      break;
    }
  }
  const final = head.model !== undefined || read.truncated || records.length >= HEAD_RECORDS;
  return head.cwd && head.startedAtMs !== undefined ? { head, final } : { final };
}

interface MessageUsage {
  input: number;
  output: number;
}

function usageOf(message: JsonRecord): MessageUsage | undefined {
  const usage = asRecord(message.usage);
  if (!usage) return undefined;
  const input =
    (asNumber(usage.input_tokens) ?? 0) +
    (asNumber(usage.cache_creation_input_tokens) ?? 0) +
    (asNumber(usage.cache_read_input_tokens) ?? 0);
  return { input, output: asNumber(usage.output_tokens) ?? 0 };
}

export class ClaudeTranscriptParser implements TranscriptParser {
  private recognized = false;
  private summary: string | undefined;
  private updatedAtMs: number | undefined;
  /** Usage per model response: one response is split over several records with the same id. */
  private usageByMessage = new Map<string, MessageUsage>();
  private responseIds = new Set<string>();
  private inputTokens = 0;
  private outputTokens = 0;
  private toolUseIds = new Set<string>();
  private toolCallsWithoutId = 0;
  private model: string | undefined;
  private turnEnded = false;
  private endedAtMs: number | undefined;

  constructor(private readonly checkout: string) {}

  reset(): void {
    this.recognized = false;
    this.summary = undefined;
    this.updatedAtMs = undefined;
    this.usageByMessage.clear();
    this.responseIds.clear();
    this.inputTokens = 0;
    this.outputTokens = 0;
    this.toolUseIds.clear();
    this.toolCallsWithoutId = 0;
    this.model = undefined;
    this.turnEnded = false;
    this.endedAtMs = undefined;
  }

  consume(value: unknown, fallbackTimeMs: number): void {
    const record = asRecord(value);
    if (!record) return;
    const time = parseTime(record.timestamp) ?? fallbackTimeMs;
    if (record.type === "assistant") this.onAssistant(record, time);
    else if (record.type === "user") this.onUser(record, time);
  }

  private setSummary(summary: string, time: number): void {
    this.summary = summary;
    this.updatedAtMs = time;
  }

  private onUser(record: JsonRecord, time: number): void {
    const message = asRecord(record.message);
    if (!message) return;
    this.recognized = true;
    if (record.isSidechain === true) return;
    const content = message.content;
    const isToolResult = asArray(content)?.some((block) => asRecord(block)?.type === "tool_result");
    if (isToolResult) return;
    // A new prompt (or a stop hook's feedback) starts another turn.
    this.turnEnded = false;
    this.endedAtMs = undefined;
    if (this.summary === undefined) this.setSummary(SUMMARY_STARTING, time);
  }

  private onAssistant(record: JsonRecord, time: number): void {
    const message = asRecord(record.message);
    const content = message && asArray(message.content);
    if (!message || !content) return;
    this.recognized = true;

    const model = asString(message.model);
    const synthetic = model === "<synthetic>";
    if (model && !synthetic) this.model = model;

    const id = asString(message.id) ?? asString(record.uuid);
    if (id && !synthetic) this.responseIds.add(id);
    const usage = usageOf(message);
    if (id && usage && !synthetic) {
      const previous = this.usageByMessage.get(id);
      this.inputTokens += usage.input - (previous?.input ?? 0);
      this.outputTokens += usage.output - (previous?.output ?? 0);
      this.usageByMessage.set(id, usage);
    }

    const stopReason = asString(message.stop_reason);
    for (const entry of content) {
      const block = asRecord(entry);
      if (!block) continue;
      switch (block.type) {
        case "thinking":
        case "redacted_thinking":
          this.setSummary(SUMMARY_THINKING, time);
          break;
        case "tool_use":
        case "server_tool_use": {
          const blockId = asString(block.id);
          if (blockId) this.toolUseIds.add(blockId);
          else this.toolCallsWithoutId += 1;
          this.setSummary(summarizeClaudeTool(asString(block.name) ?? "", block.input, this.checkout), time);
          break;
        }
        case "text":
          // Text before a tool call is commentary; otherwise the reviewer is writing its answer.
          if (stopReason !== "tool_use") this.setSummary(SUMMARY_WRITING, time);
          break;
        default:
          break;
      }
    }

    if (record.isSidechain !== true && !synthetic) {
      this.turnEnded = stopReason === "end_turn";
      this.endedAtMs = this.turnEnded ? time : undefined;
    }
  }

  snapshot(): TranscriptSnapshot {
    const hasUsage = this.usageByMessage.size > 0;
    return {
      recognized: this.recognized,
      summary: this.summary,
      updatedAtMs: this.updatedAtMs,
      turns: this.responseIds.size,
      toolCalls: this.toolUseIds.size + this.toolCallsWithoutId,
      inputTokens: hasUsage ? this.inputTokens : undefined,
      outputTokens: hasUsage ? this.outputTokens : undefined,
      model: this.model,
      ended: this.turnEnded,
      endedAtMs: this.endedAtMs,
    };
  }
}
