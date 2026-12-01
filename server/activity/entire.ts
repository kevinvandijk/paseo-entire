import path from "node:path";
import type { ActivityFs } from "./fs";
import { readSmallFile } from "./fs";
import { asArray, asPositiveInt, asRecord, asString, parseEpochSeconds, parseTime } from "./json";

/**
 * Entire's session state. Entire 0.13 writes `<git common dir>/entire-sessions/<session id>.json`
 * for every session its hooks track (shared by all worktrees of the repository), plus
 * `<id>.model` and `<id>.agent` files. `entire session list --json` reports the same sessions
 * without the owner pid or transcript path.
 */

export interface EntireSessionRecord {
  sessionId: string;
  /** Normalized agent name, for example `claude-code` or `codex`. */
  agent?: string;
  /** `agent_review` for reviewers Entire started. */
  kind?: string;
  phase?: string;
  worktreePath?: string;
  transcriptPath?: string;
  ownerPid?: number;
  /** The owner process's start time. */
  ownerStartMs?: number;
  startedAtMs?: number;
  endedAtMs?: number;
  model?: string;
  source: "state-file" | "cli";
}

export const REVIEW_SESSION_KIND = "agent_review";

/** Entire's display names (`Claude Code`, `Codex`) and agent ids (`claude-code`) as one form. */
export function normalizeAgentName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  const normalized = name.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (normalized === "claude") return "claude-code";
  return normalized || undefined;
}

/** Epoch seconds before this are not a wall-clock process start (2001-09-09). */
const MIN_EPOCH_SECONDS = 1_000_000_000;

/**
 * The owner process's start time, where Entire records it as one. Entire's `owner.start` is a
 * per-platform fingerprint: wall-clock epoch seconds on macOS (`p_starttime`), but clock ticks
 * since boot on Linux (`/proc/<pid>/stat` field 22). Only the macOS form is a time; elsewhere it
 * is left out, and matching falls back to the session's start.
 */
export function ownerStartMs(value: unknown, platform: NodeJS.Platform = process.platform): number | undefined {
  if (platform !== "darwin") return undefined;
  const ms = parseEpochSeconds(value);
  return ms !== undefined && ms >= MIN_EPOCH_SECONDS * 1000 ? ms : undefined;
}

export function isEnded(record: Pick<EntireSessionRecord, "phase" | "endedAtMs">): boolean {
  return record.phase === "ended" || record.endedAtMs !== undefined;
}

/** One session from a state file or from the session list. Undefined when it has no id. */
export function parseEntireSession(
  value: unknown,
  source: EntireSessionRecord["source"],
  fallbackId?: string,
  platform: NodeJS.Platform = process.platform,
): EntireSessionRecord | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const sessionId = asString(record.session_id) ?? asString(record.id) ?? fallbackId;
  if (!sessionId) return undefined;
  const owner = asRecord(record.owner);
  return {
    sessionId,
    agent: normalizeAgentName(asString(record.agent_type) ?? asString(record.agent)),
    kind: asString(record.kind),
    phase: asString(record.phase) ?? asString(record.status),
    worktreePath: asString(record.worktree_path),
    transcriptPath: asString(record.transcript_path),
    ownerPid: asPositiveInt(owner?.pid),
    ownerStartMs: ownerStartMs(owner?.start, platform),
    startedAtMs: parseTime(record.started_at),
    endedAtMs: parseTime(record.ended_at),
    model: asString(record.model_name) ?? asString(record.model),
    source,
  };
}

/** `entire session list --json`: an array of sessions (or an object holding one). */
export function parseEntireSessionList(value: unknown, platform: NodeJS.Platform = process.platform): EntireSessionRecord[] {
  const list = asArray(value) ?? asArray(asRecord(value)?.sessions) ?? [];
  return list
    .map((entry) => parseEntireSession(entry, "cli", undefined, platform))
    .filter((entry): entry is EntireSessionRecord => entry !== undefined);
}

const STATE_FILE = /^([^.]+)\.json$/;
const MAX_STATE_BYTES = 4 * 1024 * 1024;
/** Sessions whose state file was last written this long before the run are never reviewers. */
const STALE_SLACK_MS = 60_000;
const CLI_INTERVAL_MS = 30_000;

/**
 * Reads Entire's session state for one run. Files are parsed again only when they change, and
 * files already old when first seen are skipped for the rest of the run.
 */
export class EntireSessionStore {
  private readonly directory: string;
  private readonly cache = new Map<string, { mtimeMs: number; size: number; record?: EntireSessionRecord }>();
  private readonly stale = new Set<string>();
  private cliRecords: EntireSessionRecord[] = [];
  private cliCheckedAtMs: number | undefined;
  private cliDisabled = false;

  constructor(
    private readonly fs: ActivityFs,
    gitCommonDir: string,
    private readonly sinceMs: number,
    private readonly listSessions: (() => Promise<unknown>) | undefined,
    private readonly now: () => number,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.directory = path.join(gitCommonDir, "entire-sessions");
  }

  /** The sessions that changed during the run. Uses the CLI only when the directory is missing. */
  async scan(options: { allowCli: boolean }): Promise<EntireSessionRecord[]> {
    const names = await this.fs.readdir(this.directory);
    if (!names) return options.allowCli ? this.scanCli() : this.cliRecords;
    const records: EntireSessionRecord[] = [];
    for (const name of names) {
      const match = STATE_FILE.exec(name);
      if (!match || this.stale.has(name)) continue;
      const record = await this.readState(name, match[1]!);
      if (record) records.push(record);
    }
    return records;
  }

  private async readState(name: string, sessionId: string): Promise<EntireSessionRecord | undefined> {
    const filePath = path.join(this.directory, name);
    const info = await this.fs.stat(filePath);
    if (!info?.isFile) return undefined;
    const cached = this.cache.get(name);
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) return cached.record;
    if (!cached && info.mtimeMs < this.sinceMs - STALE_SLACK_MS) {
      this.stale.add(name);
      return undefined;
    }
    let record: EntireSessionRecord | undefined;
    const text = await readSmallFile(this.fs, filePath, MAX_STATE_BYTES);
    // A failed read is not a result: read again on the next scan, not only once the file changes.
    if (text === undefined) return cached?.record;
    try {
      record = parseEntireSession(JSON.parse(text), "state-file", sessionId, this.platform);
    } catch {
      // Being rewritten, or a format we do not know: try again when it changes.
    }
    if (record && !record.model) {
      const model = await readSmallFile(this.fs, path.join(this.directory, `${sessionId}.model`), 4096);
      record.model = model?.trim() || undefined;
    }
    this.cache.set(name, { mtimeMs: info.mtimeMs, size: info.size, record });
    return record;
  }

  private async scanCli(): Promise<EntireSessionRecord[]> {
    if (!this.listSessions || this.cliDisabled) return this.cliRecords;
    const now = this.now();
    if (this.cliCheckedAtMs !== undefined && now - this.cliCheckedAtMs < CLI_INTERVAL_MS) {
      return this.cliRecords;
    }
    this.cliCheckedAtMs = now;
    try {
      this.cliRecords = parseEntireSessionList(await this.listSessions(), this.platform).filter(
        (record) => record.startedAtMs === undefined || record.startedAtMs >= this.sinceMs - STALE_SLACK_MS,
      );
    } catch (error) {
      if ((error as { code?: unknown }).code === "ENOENT") this.cliDisabled = true;
    }
    return this.cliRecords;
  }
}
