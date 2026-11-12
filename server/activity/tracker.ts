import os from "node:os";
import path from "node:path";
import type { ReviewerActivity } from "../../shared/run-state";
import {
  CLAUDE_HEAD_BYTES,
  ClaudeTranscriptParser,
  JUDGE_DIRECTORY_PATTERN,
  claudeProjectDirectories,
  readClaudeTranscriptHead,
} from "./claude";
import {
  CODEX_HEAD_BYTES,
  CodexRolloutParser,
  WALL_CLOCK_SLACK_MS,
  codexDayDirectories,
  isExecRollout,
  parseRolloutName,
  readCodexRolloutHead,
} from "./codex";
import { entireSessionLister, readHeadCommit } from "./commands";
import {
  EntireSessionStore,
  REVIEW_SESSION_KIND,
  isEnded,
  normalizeAgentName,
  type EntireSessionRecord,
} from "./entire";
import { EntireLogWatcher } from "./entire-log";
import { nodeActivityFs, type ActivityFileInfo, type ActivityFs } from "./fs";
import { asRecord, toEpochMs } from "./json";
import {
  CheckoutMatcher,
  ENTIRE_START_WINDOW,
  SESSION_FILE_START_WINDOW,
  assignByStartTime,
  type MatchCandidate,
  type MatchReviewer,
  type MatchWindow,
} from "./link";
import { SUMMARY_DONE, SUMMARY_STARTING, SUMMARY_STOPPED } from "./summary";
import { JsonlTail } from "./tail";
import type {
  ActivityTracker,
  ActivityTrackerOptions,
  ReviewerActivityResult,
  ReviewerProcessInfo,
  TranscriptParser,
  TranscriptSnapshot,
} from "./types";

/** Sessions and files that started this long before the run are not its reviewers. */
const RUN_START_SLACK_MS = 5_000;
/** An Entire session's owner process started this close to the reviewer process (whole seconds). */
const OWN_PROCESS_WINDOW: MatchWindow = { beforeMs: 2_000, afterMs: 3_000 };
/** A child of the reviewer process (Codex's native binary) starts a little after it. */
const CHILD_PROCESS_WINDOW: MatchWindow = { beforeMs: 2_000, afterMs: 15_000 };
/** Reading session file heads while looking for reviewers is capped per poll. */
const DISCOVERY_BYTES_PER_POLL = 8 * 1024 * 1024;
const DISCOVERY_FILES_PER_POLL = 32;

interface Reviewer extends MatchReviewer {
  ownPid?: number;
  /** The reviewer's own pid and its descendants'. */
  pids: Set<number>;
}

/**
 * How sure a link is. Stronger evidence replaces a weaker link; equal evidence never does.
 * 1: a session file matched by directory, commit and start time.
 * 2: Entire's record matched by agent, model and start time, or by the linked file's session id.
 * 3: Entire's record whose owner process is the reviewer, by pid and process start time.
 */
type LinkStrength = 1 | 2 | 3;

interface Link {
  linkedBy: "entire-session" | "heuristic";
  strength: LinkStrength;
  sessionId?: string;
  transcriptPath?: string;
  /** The model Entire or the session file's head reported. */
  model?: string;
  /** The latest Entire record, for Entire links. */
  entire?: EntireSessionRecord;
  tail?: JsonlTail;
  parser: TranscriptParser;
  bytesRead: number;
}

interface HeadEntry {
  size: number;
  mtimeMs: number;
  head?: unknown;
  final: boolean;
}

const CODEX_RECORD_TYPES = new Set(["session_meta", "turn_context", "event_msg", "response_item"]);

/** Picks the Claude Code or Codex parser from the first record it recognizes. */
class DetectingParser implements TranscriptParser {
  private delegate: TranscriptParser | undefined;

  constructor(private readonly checkout: string) {}

  consume(record: unknown, fallbackTimeMs: number): void {
    if (!this.delegate) {
      const value = asRecord(record);
      const type = value?.type;
      if (typeof type !== "string") return;
      if (CODEX_RECORD_TYPES.has(type) && asRecord(value?.payload)) {
        this.delegate = new CodexRolloutParser(this.checkout);
      } else if ((type === "assistant" || type === "user") && asRecord(value?.message)) {
        this.delegate = new ClaudeTranscriptParser(this.checkout);
      } else {
        return;
      }
    }
    this.delegate.consume(record, fallbackTimeMs);
  }

  reset(): void {
    this.delegate = undefined;
  }

  snapshot(): TranscriptSnapshot {
    return this.delegate?.snapshot() ?? { recognized: false, turns: 0, toolCalls: 0, ended: false };
  }
}

function defaultHome(
  explicit: string | undefined,
  homeDir: string | undefined,
  envVariable: string,
  folder: string,
): string {
  if (explicit) return explicit;
  if (homeDir) return path.join(homeDir, folder);
  return process.env[envVariable] || path.join(os.homedir(), folder);
}

function startOf(reviewer: ReviewerProcessInfo): number {
  try {
    return toEpochMs(reviewer.startedAt);
  } catch {
    return Number.NaN;
  }
}

function iso(timeMs: number): string {
  return new Date(timeMs).toISOString();
}

/**
 * Follows what each reviewer of one run is doing. It links reviewer processes to their agent
 * sessions (Entire's session state first, then session files by directory, commit and start
 * time), tails the session files incrementally and reads Entire's log for session ends. Formats
 * it does not recognize leave a reviewer unlinked or without activity; `poll()` never rejects.
 */
export function createActivityTracker(options: ActivityTrackerOptions): ActivityTracker {
  const fs: ActivityFs = options.fs ?? nodeActivityFs;
  const now = options.now ?? Date.now;
  const claudeHome = defaultHome(options.claudeHome, options.homeDir, "CLAUDE_CONFIG_DIR", ".claude");
  const codexHome = defaultHome(options.codexHome, options.homeDir, "CODEX_HOME", ".codex");
  const sinceMs = toEpochMs(options.runStartedAt);
  const checkout = path.resolve(options.checkout);
  const checkoutMatcher = new CheckoutMatcher(fs, checkout);
  const lister =
    options.entireSessionList === false
      ? undefined
      : (options.entireSessionList ?? entireSessionLister(checkout));
  const store = new EntireSessionStore(fs, options.gitCommonDir, sinceMs, lister, now);
  const log = new EntireLogWatcher(fs, checkout, sinceMs, now);

  const links = new Map<string, Link>();
  /** Session file heads by path, re-read only when the file changes until they are final. */
  const heads = new Map<string, HeadEntry>();
  /** Session files last written before the run: not any reviewer's. */
  const staleFiles = new Set<string>();
  let discoveryBudget = { bytes: 0, files: 0 };
  let headCommit: Promise<string | undefined> | undefined;
  let closed = false;
  let inflight: Promise<Map<string, ReviewerActivityResult>> | undefined;

  function reviewersNow(): Reviewer[] {
    const list = typeof options.reviewers === "function" ? options.reviewers() : options.reviewers;
    return list.map((reviewer) => ({
      key: reviewer.key,
      agent: reviewer.agent,
      model: reviewer.model,
      startedAtMs: startOf(reviewer),
      ownPid: reviewer.pid,
      pids: new Set(
        [reviewer.pid, ...(reviewer.descendantPids ?? [])].filter(
          (pid): pid is number => typeof pid === "number",
        ),
      ),
    }));
  }

  function commit(): Promise<string | undefined> {
    const configured = options.headCommit;
    if (typeof configured === "string") return Promise.resolve(configured);
    headCommit ??= (configured ? configured() : readHeadCommit(checkout)).catch(() => undefined);
    return headCommit;
  }

  function startedDuringRun(record: EntireSessionRecord): boolean {
    const started = record.startedAtMs ?? record.ownerStartMs;
    return started !== undefined && started >= sinceMs - RUN_START_SLACK_MS;
  }

  /** Whether the session's owner process is this reviewer's process, and not an older one with its pid. */
  function ownedBy(reviewer: Reviewer, record: EntireSessionRecord): boolean {
    if (record.ownerPid === undefined || !reviewer.pids.has(record.ownerPid)) return false;
    if (!startedDuringRun(record)) return false;
    if (!Number.isFinite(reviewer.startedAtMs)) return true;
    if (record.startedAtMs !== undefined && record.startedAtMs < reviewer.startedAtMs - OWN_PROCESS_WINDOW.beforeMs) {
      return false;
    }
    const window = record.ownerPid === reviewer.ownPid ? OWN_PROCESS_WINDOW : CHILD_PROCESS_WINDOW;
    // Without the owner's start time, the session's start (after its first hook) has to do.
    const reference = record.ownerStartMs ?? record.startedAtMs;
    const afterMs = record.ownerStartMs !== undefined ? window.afterMs : ENTIRE_START_WINDOW.afterMs;
    const delta = (reference ?? Number.NaN) - reviewer.startedAtMs;
    return delta >= -window.beforeMs && delta <= afterMs;
  }

  /** Whether the session's known owner is a process other than the reviewer's known ones. */
  function contradicts(reviewer: Reviewer, record: EntireSessionRecord | undefined): boolean {
    return (
      record?.ownerPid !== undefined && reviewer.pids.size > 0 && !reviewer.pids.has(record.ownerPid)
    );
  }

  function strengthOf(key: string): number {
    return links.get(key)?.strength ?? 0;
  }

  /** The reviewer holding a session (or its file), if any. */
  function holderOf(sessionId: string, transcriptPath?: string): { key: string; link: Link } | undefined {
    for (const [key, link] of links) {
      if (link.sessionId === sessionId || (transcriptPath && link.transcriptPath === transcriptPath)) {
        return { key, link };
      }
    }
    return undefined;
  }

  function newLink(linkedBy: Link["linkedBy"], strength: LinkStrength, fields: Partial<Link>): Link {
    return { linkedBy, strength, parser: new DetectingParser(checkout), bytesRead: 0, ...fields };
  }

  /** Links a reviewer to an Entire session, taking it from any reviewer that held it with less evidence. */
  function linkToEntire(reviewer: Reviewer, record: EntireSessionRecord, strength: LinkStrength): void {
    const transcriptPath = record.transcriptPath ?? log.sessions.get(record.sessionId)?.transcriptPath;
    for (const [key, other] of links) {
      if (key === reviewer.key) continue;
      const same = other.sessionId === record.sessionId || (transcriptPath && other.transcriptPath === transcriptPath);
      if (same) links.delete(key);
    }
    const existing = links.get(reviewer.key);
    const sameFile = transcriptPath
      ? existing?.transcriptPath === transcriptPath
      : existing?.sessionId === record.sessionId;
    // The file already being read is the one Entire records: keep what was read.
    const link =
      existing && sameFile ? existing : newLink("entire-session", strength, { transcriptPath });
    link.linkedBy = "entire-session";
    link.strength = strength;
    link.sessionId = record.sessionId;
    link.entire = record;
    link.model = record.model ?? link.model;
    links.set(reviewer.key, link);
  }

  function linkFromEntire(reviewers: Reviewer[], records: EntireSessionRecord[]): void {
    for (const link of links.values()) {
      if (link.linkedBy !== "entire-session" || !link.sessionId) continue;
      const latest = records.find((record) => record.sessionId === link.sessionId);
      if (latest) {
        link.entire = latest;
        link.model = latest.model ?? link.model;
        link.transcriptPath ??= latest.transcriptPath;
      }
    }

    // 3: the session's owner is the reviewer's process (or, for Codex, its native child).
    for (const reviewer of reviewers) {
      if (strengthOf(reviewer.key) >= 3) continue;
      const owned = records
        .filter((record) => ownedBy(reviewer, record))
        .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
      const record = owned.find((entry) => {
        const holder = holderOf(entry.sessionId, entry.transcriptPath);
        return !holder || holder.key === reviewer.key || holder.link.strength < 3;
      });
      if (record) linkToEntire(reviewer, record, 3);
    }

    // 2: Entire records the session of the file the heuristic linked.
    for (const reviewer of reviewers) {
      const link = links.get(reviewer.key);
      if (link?.strength !== 1 || !link.sessionId) continue;
      const record = records.find((entry) => entry.sessionId === link.sessionId);
      if (record && startedDuringRun(record) && !contradicts(reviewer, record)) {
        linkToEntire(reviewer, record, 2);
      }
    }

    // 2: a review session of the same agent and model that started just after the reviewer.
    const ownedPids = new Set(reviewers.flatMap((reviewer) => [...reviewer.pids]));
    const pending = reviewers.filter(
      (reviewer) => strengthOf(reviewer.key) < 2 && Number.isFinite(reviewer.startedAtMs),
    );
    if (pending.length === 0) return;
    const candidates = records
      .filter(
        (record) =>
          record.kind === REVIEW_SESSION_KIND &&
          startedDuringRun(record) &&
          (record.ownerPid === undefined || !ownedPids.has(record.ownerPid)) &&
          (holderOf(record.sessionId, record.transcriptPath)?.link.strength ?? 0) < 2,
      )
      .map((record) => ({
        id: record.sessionId,
        agent: record.agent,
        startedAtMs: record.ownerStartMs ?? record.startedAtMs,
        model: record.model,
        record,
      }));
    const assigned = assignByStartTime(
      pending,
      candidates,
      ENTIRE_START_WINDOW,
      (reviewer, candidate) => !contradicts(reviewer, candidate.record),
    );
    for (const reviewer of pending) {
      const sessionId = assigned.get(reviewer.key);
      const candidate = sessionId && candidates.find((entry) => entry.id === sessionId);
      if (candidate) linkToEntire(reviewer, candidate.record, 2);
    }
  }

  /**
   * A session file's head once it is final. Unchanged files are not read again, and reads stop
   * for this poll when the discovery budget is spent.
   */
  async function headOf<T>(
    filePath: string,
    info: ActivityFileInfo,
    maxBytes: number,
    read: (fs: ActivityFs, filePath: string) => Promise<{ head?: T; final: boolean }>,
  ): Promise<T | undefined> {
    const cached = heads.get(filePath);
    if (cached?.final) return cached.head as T | undefined;
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) return undefined;
    const cost = Math.min(info.size, maxBytes);
    if (discoveryBudget.files <= 0 || cost > discoveryBudget.bytes) return undefined;
    discoveryBudget.files -= 1;
    discoveryBudget.bytes -= cost;
    const { head, final } = await read(fs, filePath);
    heads.set(filePath, { size: info.size, mtimeMs: info.mtimeMs, head, final });
    return final ? head : undefined;
  }

  /** Files in `paths` written since the run started, newest first. */
  async function recentFiles(paths: string[]): Promise<{ filePath: string; info: ActivityFileInfo }[]> {
    const files: { filePath: string; info: ActivityFileInfo }[] = [];
    for (const filePath of paths) {
      if (staleFiles.has(filePath)) continue;
      const info = await fs.stat(filePath);
      if (!info?.isFile) continue;
      if (info.mtimeMs < sinceMs - RUN_START_SLACK_MS) {
        if (!heads.has(filePath)) staleFiles.add(filePath);
        continue;
      }
      files.push({ filePath, info });
    }
    return files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  }

  interface FileCandidate extends MatchCandidate {
    sessionId: string;
  }

  interface Taken {
    paths: Set<string>;
    sessions: Set<string>;
  }

  async function codexCandidates(pending: Reviewer[], taken: Taken): Promise<FileCandidate[]> {
    const paths: string[] = [];
    for (const directory of codexDayDirectories(codexHome, pending.map((reviewer) => reviewer.startedAtMs))) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        const parsed = parseRolloutName(name);
        // The name's local time is only a wide prefilter; the session metadata decides.
        const near =
          parsed &&
          pending.some((reviewer) => Math.abs(parsed.wallClockMs - reviewer.startedAtMs) <= WALL_CLOCK_SLACK_MS);
        const filePath = path.join(directory, name);
        if (near && !taken.paths.has(filePath)) paths.push(filePath);
      }
    }
    const candidates: FileCandidate[] = [];
    for (const { filePath, info } of await recentFiles(paths)) {
      const head = await headOf(filePath, info, CODEX_HEAD_BYTES, readCodexRolloutHead);
      if (!head || !isExecRollout(head) || !(await checkoutMatcher.matches(head.cwd))) continue;
      const sessionId = head.threadId ?? parseRolloutName(path.basename(filePath))?.threadId;
      if (!sessionId || taken.sessions.has(sessionId)) continue;
      const expected = await commit();
      if (expected && head.commit && head.commit !== expected) continue;
      candidates.push({ id: filePath, agent: "codex", startedAtMs: head.startedAtMs, model: head.model, sessionId });
    }
    return candidates;
  }

  async function claudeCandidates(taken: Taken): Promise<FileCandidate[]> {
    const paths: string[] = [];
    for (const directory of await claudeProjectDirectories(fs, claudeHome, await checkoutMatcher.paths())) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        const filePath = path.join(directory, name);
        if (name.endsWith(".jsonl") && !taken.paths.has(filePath)) paths.push(filePath);
      }
    }
    const candidates: FileCandidate[] = [];
    for (const { filePath, info } of await recentFiles(paths)) {
      const head = await headOf(filePath, info, CLAUDE_HEAD_BYTES, readClaudeTranscriptHead);
      if (!head?.cwd || JUDGE_DIRECTORY_PATTERN.test(head.cwd)) continue;
      // Reviewers run `claude -p`; an interactive session in the same checkout is not one.
      if (head.entrypoint === "cli" || !(await checkoutMatcher.matches(head.cwd))) continue;
      const sessionId = head.sessionId ?? path.basename(filePath, ".jsonl");
      if (taken.sessions.has(sessionId)) continue;
      candidates.push({ id: filePath, agent: "claude-code", startedAtMs: head.startedAtMs, model: head.model, sessionId });
    }
    return candidates;
  }

  async function linkFromSessionFiles(reviewers: Reviewer[], records: EntireSessionRecord[]): Promise<void> {
    const pending = reviewers.filter(
      (reviewer) => !links.has(reviewer.key) && Number.isFinite(reviewer.startedAtMs),
    );
    if (pending.length === 0) return;
    const taken: Taken = { paths: new Set(), sessions: new Set() };
    for (const link of links.values()) {
      if (link.transcriptPath) taken.paths.add(link.transcriptPath);
      if (link.sessionId) taken.sessions.add(link.sessionId);
    }
    const byAgent = (agent: string) =>
      pending.filter((reviewer) => normalizeAgentName(reviewer.agent) === agent);
    const codex = byAgent("codex");
    const claude = byAgent("claude-code");
    const candidates = [
      ...(codex.length > 0 ? await codexCandidates(codex, taken) : []),
      ...(claude.length > 0 ? await claudeCandidates(taken) : []),
    ];
    const recordOf = new Map(records.map((record) => [record.sessionId, record]));
    const assigned = assignByStartTime(
      [...codex, ...claude],
      candidates,
      SESSION_FILE_START_WINDOW,
      // Entire knows this session's owner, and it is not this reviewer.
      (reviewer, candidate) => !contradicts(reviewer, recordOf.get(candidate.sessionId)),
    );
    for (const [key, filePath] of assigned) {
      const candidate = candidates.find((entry) => entry.id === filePath);
      links.set(
        key,
        newLink("heuristic", 1, { sessionId: candidate?.sessionId, transcriptPath: filePath, model: candidate?.model }),
      );
    }
  }

  /** Where a session's file is when Entire's record does not say. */
  async function findTranscript(link: Link, reviewer: Reviewer): Promise<string | undefined> {
    const sessionId = link.sessionId;
    if (!sessionId) return undefined;
    const fromLog = log.sessions.get(sessionId)?.transcriptPath;
    if (fromLog) return fromLog;
    const agent = normalizeAgentName(link.entire?.agent ?? reviewer.agent);
    if (agent === "claude-code") {
      for (const directory of await claudeProjectDirectories(fs, claudeHome, await checkoutMatcher.paths())) {
        const filePath = path.join(directory, `${sessionId}.jsonl`);
        if ((await fs.stat(filePath))?.isFile) return filePath;
      }
    } else if (agent === "codex") {
      const times = [link.entire?.startedAtMs, reviewer.startedAtMs].filter(
        (time): time is number => time !== undefined && Number.isFinite(time),
      );
      for (const directory of codexDayDirectories(codexHome, times)) {
        const name = (await fs.readdir(directory))?.find((entry) => entry.endsWith(`-${sessionId}.jsonl`));
        if (name) return path.join(directory, name);
      }
    }
    return undefined;
  }

  async function follow(reviewer: Reviewer): Promise<void> {
    const link = links.get(reviewer.key);
    if (!link) return;
    link.transcriptPath ??= await findTranscript(link, reviewer);
    if (!link.transcriptPath) return;
    link.tail ??= new JsonlTail(link.transcriptPath, fs);
    const fallbackTime = now();
    const { bytesRead } = await link.tail.read({
      record: (value) => link.parser.consume(value, fallbackTime),
      reset: () => {
        link.parser.reset();
        link.bytesRead = 0;
      },
    });
    link.bytesRead += bytesRead;
  }

  function resultFor(reviewer: Reviewer): ReviewerActivityResult {
    const link = links.get(reviewer.key);
    if (!link) return { linkedBy: "none" };
    const snapshot = link.parser.snapshot();
    const logSession = link.sessionId ? log.sessions.get(link.sessionId) : undefined;
    const entireEndedAtMs =
      link.entire && isEnded(link.entire)
        ? (link.entire.endedAtMs ?? logSession?.endedAtMs ?? now())
        : logSession?.endedAtMs;
    const ended = entireEndedAtMs !== undefined || snapshot.ended;
    const endedAtMs = entireEndedAtMs ?? (snapshot.ended ? snapshot.endedAtMs : undefined);

    let activity: ReviewerActivity | undefined;
    if (snapshot.recognized) {
      const summary = ended
        ? snapshot.summary === SUMMARY_STOPPED
          ? SUMMARY_STOPPED
          : SUMMARY_DONE
        : (snapshot.summary ?? SUMMARY_STARTING);
      const updatedAtMs = Math.max(snapshot.updatedAtMs ?? 0, ended ? (endedAtMs ?? 0) : 0) || now();
      activity = {
        summary,
        updatedAt: iso(updatedAtMs),
        turns: snapshot.turns,
        toolCalls: snapshot.toolCalls,
        ...(snapshot.inputTokens !== undefined ? { inputTokens: snapshot.inputTokens } : {}),
        ...(snapshot.outputTokens !== undefined ? { outputTokens: snapshot.outputTokens } : {}),
      };
    } else if (link.bytesRead === 0 && !ended) {
      // Linked, but its session file has nothing yet.
      const startedAtMs = logSession?.startedAtMs ?? link.entire?.startedAtMs ?? now();
      activity = { summary: SUMMARY_STARTING, updatedAt: iso(startedAtMs) };
    }

    return {
      linkedBy: link.linkedBy,
      ...(link.sessionId ? { sessionId: link.sessionId } : {}),
      ...(link.transcriptPath ? { transcriptPath: link.transcriptPath } : {}),
      ...((snapshot.model ?? link.model) ? { model: snapshot.model ?? link.model } : {}),
      ...(activity ? { activity } : {}),
      ended,
      ...(ended && endedAtMs !== undefined ? { endedAt: iso(endedAtMs) } : {}),
    };
  }

  async function attempt<T>(step: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await step();
    } catch {
      return fallback;
    }
  }

  async function pollOnce(): Promise<Map<string, ReviewerActivityResult>> {
    const reviewers = reviewersNow();
    await attempt(() => log.read(), undefined);
    const needsLink = reviewers.some((reviewer) => strengthOf(reviewer.key) < 3);
    const records = await attempt(() => store.scan({ allowCli: needsLink }), []);
    const here: EntireSessionRecord[] = [];
    for (const record of records) {
      if (await attempt(() => checkoutMatcher.matches(record.worktreePath), false)) here.push(record);
    }
    linkFromEntire(reviewers, here);
    discoveryBudget = { bytes: DISCOVERY_BYTES_PER_POLL, files: DISCOVERY_FILES_PER_POLL };
    await attempt(() => linkFromSessionFiles(reviewers, here), undefined);
    for (const reviewer of reviewers) await attempt(() => follow(reviewer), undefined);
    return new Map(reviewers.map((reviewer) => [reviewer.key, resultFor(reviewer)]));
  }

  return {
    poll() {
      if (closed) return Promise.resolve(new Map());
      inflight ??= pollOnce()
        .catch(() => {
          try {
            return new Map(reviewersNow().map((reviewer) => [reviewer.key, resultFor(reviewer)]));
          } catch {
            return new Map<string, ReviewerActivityResult>();
          }
        })
        .finally(() => {
          inflight = undefined;
        });
      return inflight;
    },
    close() {
      closed = true;
      links.clear();
      heads.clear();
    },
  };
}
