// Synthetic session files for the activity tracker tests. Every id, path and text here is made up.
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { codexDayDirectory } from "../../server/activity/codex";
import { encodeClaudeProjectName } from "../../server/activity/claude";

export const RUN_START = Date.parse("2026-03-04T10:00:00.000Z");
export const at = (offsetMs: number) => new Date(RUN_START + offsetMs).toISOString();
export const COMMIT = "1111111111111111111111111111111111111111";

export interface Sandbox {
  root: string;
  home: string;
  checkout: string;
  commonDir: string;
  claudeHome: string;
  codexHome: string;
  cleanup(): void;
}

export function createSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "activity-test-")));
  const home = path.join(root, "home");
  const checkout = path.join(root, "example-repo");
  const commonDir = path.join(checkout, ".git");
  mkdirSync(home, { recursive: true });
  mkdirSync(commonDir, { recursive: true });
  return {
    root,
    home,
    checkout,
    commonDir,
    claudeHome: path.join(home, ".claude"),
    codexHome: path.join(home, ".codex"),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

export function jsonl(records: readonly unknown[]): string {
  return records.map((record) => `${JSON.stringify(record)}\n`).join("");
}

export function writeJsonl(filePath: string, records: readonly unknown[], tail = ""): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, jsonl(records) + tail);
}

export function appendJsonl(filePath: string, records: readonly unknown[], tail = ""): void {
  appendFileSync(filePath, jsonl(records) + tail);
}

export function appendText(filePath: string, text: string): void {
  appendFileSync(filePath, text);
}

export function setMtime(filePath: string, timeMs: number): void {
  const seconds = timeMs / 1000;
  utimesSync(filePath, seconds, seconds);
}

// Claude Code transcripts

export function claudeTranscriptPath(claudeHome: string, cwd: string, sessionId: string): string {
  return path.join(claudeHome, "projects", encodeClaudeProjectName(cwd), `${sessionId}.jsonl`);
}

export function claudeStart(options: {
  sessionId: string;
  cwd: string;
  offsetMs: number;
  entrypoint?: string;
}): unknown[] {
  const common = {
    sessionId: options.sessionId,
    cwd: options.cwd,
    entrypoint: options.entrypoint ?? "sdk-cli",
    timestamp: at(options.offsetMs),
  };
  return [
    { type: "session-owner", sessionId: options.sessionId },
    {
      type: "queue-operation",
      operation: "enqueue",
      timestamp: at(options.offsetMs),
      sessionId: options.sessionId,
      content: "PROMPT TEXT THAT MUST NOT SHOW",
    },
    { type: "attachment", attachment: { type: "environment" }, ...common },
    {
      type: "user",
      message: { role: "user", content: "PROMPT TEXT THAT MUST NOT SHOW" },
      ...common,
    },
    { type: "file-history-snapshot", snapshot: {} },
  ];
}

export function claudeAssistant(options: {
  id: string;
  offsetMs: number;
  blocks: unknown[];
  stop?: string | null;
  usage?: { input: number; cacheRead?: number; output: number };
  model?: string;
  sidechain?: boolean;
}): unknown {
  return {
    type: "assistant",
    isSidechain: options.sidechain ?? false,
    timestamp: at(options.offsetMs),
    message: {
      id: options.id,
      role: "assistant",
      model: options.model ?? "claude-model-1",
      content: options.blocks,
      stop_reason: options.stop ?? null,
      usage: options.usage
        ? {
            input_tokens: options.usage.input,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: options.usage.cacheRead ?? 0,
            output_tokens: options.usage.output,
          }
        : undefined,
    },
  };
}

export function claudeToolResult(toolUseId: string, offsetMs: number): unknown {
  return {
    type: "user",
    timestamp: at(offsetMs),
    message: {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: toolUseId, content: "FILE CONTENTS THAT MUST NOT SHOW" }],
    },
    toolUseResult: { stdout: "FILE CONTENTS THAT MUST NOT SHOW" },
  };
}

// Codex rollouts

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function rolloutPath(codexHome: string, startMs: number, threadId: string): string {
  const date = new Date(startMs);
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  return path.join(codexDayDirectory(codexHome, startMs), `rollout-${local}-${threadId}.jsonl`);
}

export function codexStart(options: {
  threadId: string;
  cwd: string;
  offsetMs: number;
  model?: string;
  commit?: string;
  originator?: string;
  source?: string;
}): unknown[] {
  return [
    {
      timestamp: at(options.offsetMs),
      type: "session_meta",
      payload: {
        id: options.threadId,
        timestamp: at(options.offsetMs),
        cwd: options.cwd,
        originator: options.originator ?? "codex_exec",
        source: options.source ?? "exec",
        cli_version: "0.0.0",
        base_instructions: { text: "INSTRUCTIONS THAT MUST NOT SHOW" },
        git: { commit_hash: options.commit ?? COMMIT, branch: "example-branch" },
      },
    },
    {
      timestamp: at(options.offsetMs),
      type: "event_msg",
      payload: { type: "task_started", turn_id: "turn-1" },
    },
    {
      timestamp: at(options.offsetMs + 100),
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "PROMPT TEXT THAT MUST NOT SHOW" }] },
    },
    {
      timestamp: at(options.offsetMs + 100),
      type: "turn_context",
      payload: { turn_id: "turn-1", cwd: options.cwd, model: options.model ?? "codex-model-1" },
    },
  ];
}

export function codexEvent(offsetMs: number, payload: Record<string, unknown>): unknown {
  return { timestamp: at(offsetMs), type: "event_msg", payload };
}

export function codexItem(offsetMs: number, payload: Record<string, unknown>): unknown {
  return { timestamp: at(offsetMs), type: "response_item", payload };
}

export function codexTokens(offsetMs: number, input: number, output: number): unknown {
  return codexEvent(offsetMs, {
    type: "token_count",
    info: {
      total_token_usage: { input_tokens: input, cached_input_tokens: 0, output_tokens: output, total_tokens: input + output },
      last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output },
    },
  });
}

// Entire session state and log

export function entireStatePath(commonDir: string, sessionId: string): string {
  return path.join(commonDir, "entire-sessions", `${sessionId}.json`);
}

export function writeEntireState(
  commonDir: string,
  options: {
    sessionId: string;
    agentType: string;
    worktreePath: string;
    transcriptPath?: string;
    ownerPid?: number;
    /** When the owner process started; defaults to the session start. */
    ownerStartOffsetMs?: number;
    offsetMs: number;
    kind?: string;
    phase?: string;
    endedOffsetMs?: number;
    model?: string;
    modelFile?: string;
  },
): string {
  const filePath = entireStatePath(commonDir, options.sessionId);
  mkdirSync(path.dirname(filePath), { recursive: true });
  const state: Record<string, unknown> = {
    session_id: options.sessionId,
    cli_version: "0.0.0",
    base_commit: COMMIT,
    worktree_path: options.worktreePath,
    worktree_id: "example-repo",
    started_at: at(options.offsetMs),
    phase: options.phase ?? "active",
    agent_type: options.agentType,
    transcript_path: options.transcriptPath,
    review_prompt: "PROMPT TEXT THAT MUST NOT SHOW",
    owner: options.ownerPid
      ? {
          pid: options.ownerPid,
          start: String((RUN_START + (options.ownerStartOffsetMs ?? options.offsetMs)) / 1000),
          host: "example-host",
          name: "agent",
        }
      : undefined,
  };
  if (options.kind !== "") state.kind = options.kind ?? "agent_review";
  if (options.endedOffsetMs !== undefined) state.ended_at = at(options.endedOffsetMs);
  if (options.model) state.model_name = options.model;
  writeFileSync(filePath, JSON.stringify(state));
  if (options.modelFile) writeFileSync(path.join(path.dirname(filePath), `${options.sessionId}.model`), options.modelFile);
  writeFileSync(path.join(path.dirname(filePath), `${options.sessionId}.trail-scope.json`), "{}");
  return filePath;
}

export function entireLogPath(checkout: string): string {
  return path.join(checkout, ".entire", "logs", "entire.log");
}

export function entireLogLine(options: {
  offsetMs: number;
  sessionId: string;
  msg: string;
  agent?: string;
  component?: string;
  event?: string;
  from?: string;
  to?: string;
  sessionRef?: string;
  model?: string;
}): unknown {
  return {
    time: at(options.offsetMs),
    level: "INFO",
    msg: options.msg,
    component: options.component ?? "lifecycle",
    agent: options.agent ?? "claude-code",
    event: options.event,
    session_id: options.sessionId,
    session_ref: options.sessionRef,
    from: options.from,
    to: options.to,
    model: options.model,
  };
}
