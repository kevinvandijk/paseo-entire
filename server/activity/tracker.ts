import os from "node:os";
import path from "node:path";
import type { ReviewerActivity } from "../../shared/run-state";
import {
  ClaudeTranscriptParser,
  JUDGE_DIRECTORY_PATTERN,
  claudeProjectDirectories,
  readClaudeTranscriptHead,
} from "./claude";
import {
  CodexRolloutParser,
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
import { nodeActivityFs, type ActivityFs } from "./fs";
import { asRecord, toEpochMs } from "./json";
import {
  CheckoutMatcher,
  ENTIRE_START_WINDOW,
  SESSION_FILE_START_WINDOW,
  assignByStartTime,
  type MatchCandidate,
  type MatchReviewer,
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

interface Reviewer extends MatchReviewer {
  pids: Set<number>;
}

interface Link {
  linkedBy: "entire-session" | "heuristic";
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
  /** Session file heads that will not change any more (undefined: not a candidate). */
  const finalHeads = new Map<string, unknown>();
  /** Claude transcripts last written before the run. */
  const staleTranscripts = new Set<string>();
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
    return started === undefined || started >= sinceMs - RUN_START_SLACK_MS;
  }

  function newLink(linkedBy: Link["linkedBy"], fields: Partial<Link>): Link {
    return { linkedBy, parser: new DetectingParser(checkout), bytesRead: 0, ...fields };
  }

  /** Drops other reviewers' heuristic links to a session or file an Entire link now owns. */
  function releaseConflicts(owner: string, link: Link): void {
    for (const [key, other] of links) {
      if (key === owner || other.linkedBy !== "heuristic") continue;
      const sameSession = link.sessionId !== undefined && other.sessionId === link.sessionId;
      const sameFile = link.transcriptPath !== undefined && other.transcriptPath === link.transcriptPath;
      if (sameSession || sameFile) links.delete(key);
    }
  }

  function linkToEntire(reviewer: Reviewer, record: EntireSessionRecord): void {
    const transcriptPath = record.transcriptPath ?? log.sessions.get(record.sessionId)?.transcriptPath;
    const existing = links.get(reviewer.key);
    const sameFile = transcriptPath
      ? existing?.transcriptPath === transcriptPath
      : existing?.sessionId === record.sessionId;
    let link: Link;
    if (existing && sameFile) {
      // The session file found by the heuristic is the one Entire records: keep reading it.
      link = existing;
      link.linkedBy = "entire-session";
      link.sessionId = record.sessionId;
    } else {
      link = newLink("entire-session", { sessionId: record.sessionId, transcriptPath });
    }
    link.entire = record;
    link.model = record.model ?? link.model;
    links.set(reviewer.key, link);
    releaseConflicts(reviewer.key, link);
  }

  function linkFromEntire(reviewers: Reviewer[], records: EntireSessionRecord[]): void {
    const claimed = new Set<string>();
    for (const link of links.values()) {
      if (link.linkedBy !== "entire-session" || !link.sessionId) continue;
      claimed.add(link.sessionId);
      const latest = records.find((record) => record.sessionId === link.sessionId);
      if (latest) {
        link.entire = latest;
        link.model = latest.model ?? link.model;
        link.transcriptPath ??= latest.transcriptPath;
      }
    }
    const pending = reviewers.filter((reviewer) => links.get(reviewer.key)?.linkedBy !== "entire-session");
    if (pending.length === 0) return;

    // A session file found by the heuristic whose session Entire now records.
    for (const reviewer of pending) {
      const sessionId = links.get(reviewer.key)?.sessionId;
      const record = sessionId && !claimed.has(sessionId) && records.find((entry) => entry.sessionId === sessionId);
      if (!record) continue;
      claimed.add(record.sessionId);
      linkToEntire(reviewer, record);
    }

    // The session's owner process is the reviewer (or, for Codex, its native child).
    for (const reviewer of pending) {
      if (reviewer.pids.size === 0 || links.get(reviewer.key)?.linkedBy === "entire-session") continue;
      const record = records.find(
        (candidate) =>
          candidate.ownerPid !== undefined &&
          reviewer.pids.has(candidate.ownerPid) &&
          !claimed.has(candidate.sessionId) &&
          startedDuringRun(candidate),
      );
      if (!record) continue;
      claimed.add(record.sessionId);
      linkToEntire(reviewer, record);
    }

    // Otherwise a review session of the same agent that started just after the reviewer.
    const ownedPids = new Set(reviewers.flatMap((reviewer) => [...reviewer.pids]));
    const remaining = pending.filter(
      (reviewer) =>
        links.get(reviewer.key)?.linkedBy !== "entire-session" && Number.isFinite(reviewer.startedAtMs),
    );
    if (remaining.length === 0) return;
    const candidates = records.filter(
      (record) =>
        !claimed.has(record.sessionId) &&
        record.kind === REVIEW_SESSION_KIND &&
        (record.ownerPid === undefined || !ownedPids.has(record.ownerPid)) &&
        startedDuringRun(record),
    );
    const assigned = assignByStartTime(
      remaining,
      candidates.map(
        (record): MatchCandidate => ({
          id: record.sessionId,
          agent: record.agent,
          startedAtMs: record.ownerStartMs ?? record.startedAtMs,
          model: record.model,
        }),
      ),
      ENTIRE_START_WINDOW,
    );
    for (const reviewer of remaining) {
      const sessionId = assigned.get(reviewer.key);
      const record = sessionId && candidates.find((candidate) => candidate.sessionId === sessionId);
      if (record) linkToEntire(reviewer, record);
    }
  }

  async function finalHead<T>(
    filePath: string,
    read: (fs: ActivityFs, filePath: string) => Promise<{ head?: T; final: boolean }>,
  ): Promise<T | undefined> {
    if (finalHeads.has(filePath)) return finalHeads.get(filePath) as T | undefined;
    const { head, final } = await read(fs, filePath);
    if (!final) return undefined;
    finalHeads.set(filePath, head);
    return head;
  }

  interface FileCandidate extends MatchCandidate {
    sessionId?: string;
  }

  async function codexCandidates(
    pending: Reviewer[],
    taken: { paths: Set<string>; sessions: Set<string> },
  ): Promise<FileCandidate[]> {
    const window = SESSION_FILE_START_WINDOW;
    const directories = codexDayDirectories(
      codexHome,
      pending.map((reviewer) => reviewer.startedAtMs),
    );
    const candidates: FileCandidate[] = [];
    for (const directory of directories) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        const parsed = parseRolloutName(name);
        if (!parsed) continue;
        // File names carry the local start time to the second.
        const near = pending.some(
          (reviewer) =>
            parsed.startedAtMs >= reviewer.startedAtMs - window.beforeMs - 1_000 &&
            parsed.startedAtMs <= reviewer.startedAtMs + window.afterMs + 1_000,
        );
        const filePath = path.join(directory, name);
        if (!near || taken.paths.has(filePath)) continue;
        const head = await finalHead(filePath, readCodexRolloutHead);
        if (!head || !isExecRollout(head) || !(await checkoutMatcher.matches(head.cwd))) continue;
        const sessionId = head.threadId ?? parsed.threadId;
        if (taken.sessions.has(sessionId)) continue;
        const expected = await commit();
        if (expected && head.commit && head.commit !== expected) continue;
        candidates.push({ id: filePath, agent: "codex", startedAtMs: head.startedAtMs, model: head.model, sessionId });
      }
    }
    return candidates;
  }

  async function claudeCandidates(taken: { paths: Set<string>; sessions: Set<string> }): Promise<FileCandidate[]> {
    const candidates: FileCandidate[] = [];
    const directories = await claudeProjectDirectories(fs, claudeHome, await checkoutMatcher.paths());
    for (const directory of directories) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        if (!name.endsWith(".jsonl")) continue;
        const filePath = path.join(directory, name);
        if (staleTranscripts.has(filePath) || taken.paths.has(filePath)) continue;
        if (!finalHeads.has(filePath)) {
          const info = await fs.stat(filePath);
          if (!info?.isFile) continue;
          if (info.mtimeMs < sinceMs - RUN_START_SLACK_MS) {
            staleTranscripts.add(filePath);
            continue;
          }
        }
        const head = await finalHead(filePath, readClaudeTranscriptHead);
        if (!head?.cwd || JUDGE_DIRECTORY_PATTERN.test(head.cwd)) continue;
        // Reviewers run `claude -p`; an interactive session in the same checkout is not one.
        if (head.entrypoint === "cli" || !(await checkoutMatcher.matches(head.cwd))) continue;
        const sessionId = head.sessionId ?? path.basename(name, ".jsonl");
        if (taken.sessions.has(sessionId)) continue;
        candidates.push({ id: filePath, agent: "claude-code", startedAtMs: head.startedAtMs, model: head.model, sessionId });
      }
    }
    return candidates;
  }

  async function linkFromSessionFiles(reviewers: Reviewer[]): Promise<void> {
    const pending = reviewers.filter(
      (reviewer) => !links.has(reviewer.key) && Number.isFinite(reviewer.startedAtMs),
    );
    if (pending.length === 0) return;
    const taken = { paths: new Set<string>(), sessions: new Set<string>() };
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
    const assigned = assignByStartTime([...codex, ...claude], candidates, SESSION_FILE_START_WINDOW);
    for (const [key, filePath] of assigned) {
      const candidate = candidates.find((entry) => entry.id === filePath);
      links.set(
        key,
        newLink("heuristic", { sessionId: candidate?.sessionId, transcriptPath: filePath, model: candidate?.model }),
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
    const needsLink = reviewers.some((reviewer) => links.get(reviewer.key)?.linkedBy !== "entire-session");
    const records = await attempt(() => store.scan({ allowCli: needsLink }), []);
    const here: EntireSessionRecord[] = [];
    for (const record of records) {
      if (await attempt(() => checkoutMatcher.matches(record.worktreePath), false)) here.push(record);
    }
    linkFromEntire(reviewers, here);
    await attempt(() => linkFromSessionFiles(reviewers), undefined);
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
      finalHeads.clear();
    },
  };
}
