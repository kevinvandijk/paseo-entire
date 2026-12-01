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
  pairable,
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
/** A session file head still being written can turn into a candidate; after this long unchanged it no longer counts. */
const UNSETTLED_HEAD_MS = 30_000;

interface Reviewer extends MatchReviewer {
  ownPid?: number;
  /** The reviewer's own pid and its descendants'. */
  pids: Set<number>;
}

/**
 * How sure a link is. Links are worked out again from the current evidence on every poll, the
 * strongest first, so stronger evidence wins and a link that evidence now contradicts is dropped.
 * 1: a session file matched by directory, commit and start time.
 * 2: Entire's record matched by agent, model and start time, or by the matched file's session id.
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
  /** Whether the link rests on a session file found by discovery (and may be kept while it is incomplete). */
  fileBacked: boolean;
  /** When the session was first seen ended without an end time, so that time does not move. */
  fallbackEndedAtMs?: number;
  tail?: JsonlTail;
  parser: TranscriptParser;
  bytesRead: number;
}

interface HeadEntry {
  size: number;
  mtimeMs: number;
  /** The file's inode, so a file replaced at the same path is read again. */
  ino: number;
  head?: unknown;
  final: boolean;
  /** When this size and mtime were read (tracker clock). */
  readAtMs: number;
}

/** What the evidence of one poll says a reviewer's link should be. */
interface Proposal {
  strength: LinkStrength;
  linkedBy: Link["linkedBy"];
  sessionId?: string;
  transcriptPath?: string;
  record?: EntireSessionRecord;
  model?: string;
  fileBacked?: boolean;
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
  const store = new EntireSessionStore(fs, options.gitCommonDir, sinceMs, lister, now, options.platform ?? process.platform);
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

  /** The commit under review. A found commit is kept for the run; an unavailable one is looked up again. */
  function commit(): Promise<string | undefined> {
    const configured = options.headCommit;
    if (typeof configured === "string") return Promise.resolve(configured);
    headCommit ??= (configured ? configured() : readHeadCommit(checkout))
      .catch(() => undefined)
      .then((found) => {
        if (found === undefined) headCommit = undefined;
        return found;
      });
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

  function newLink(proposal: Proposal): Link {
    return {
      linkedBy: proposal.linkedBy,
      strength: proposal.strength,
      sessionId: proposal.sessionId,
      transcriptPath: proposal.transcriptPath,
      entire: proposal.record,
      model: proposal.model,
      fileBacked: proposal.fileBacked === true,
      parser: new DetectingParser(checkout),
      bytesRead: 0,
    };
  }

  /**
   * A session file's head. Unchanged files are not read again; reads stop for this poll when the
   * discovery budget is spent (`unread`). `settled`: it will not turn into a candidate any more.
   */
  async function headOf<T>(
    filePath: string,
    info: ActivityFileInfo,
    maxBytes: number,
    read: (fs: ActivityFs, filePath: string) => Promise<{ head?: T; final: boolean; failed?: boolean }>,
  ): Promise<{ status: "final" | "partial" | "unread"; head?: T; settled: boolean }> {
    let cached = heads.get(filePath);
    // Another file at the path (a new inode) or a shorter one: its head is read again.
    const replaced =
      cached !== undefined &&
      ((info.ino !== 0 && cached.ino !== 0 && info.ino !== cached.ino) || info.size < cached.size);
    if (replaced) {
      heads.delete(filePath);
      cached = undefined;
    }
    if (cached?.final) return { status: "final", head: cached.head as T | undefined, settled: true };
    if (cached && cached.size === info.size && cached.mtimeMs === info.mtimeMs) {
      const settled = now() - cached.readAtMs >= UNSETTLED_HEAD_MS;
      return { status: "partial", head: cached.head as T | undefined, settled };
    }
    const cost = Math.min(info.size, maxBytes);
    if (discoveryBudget.files <= 0 || cost > discoveryBudget.bytes) return { status: "unread", settled: false };
    discoveryBudget.files -= 1;
    discoveryBudget.bytes -= cost;
    const { head, final, failed } = await read(fs, filePath);
    // A failed read is not cached: the next poll reads the file again, changed or not.
    if (failed || closed) return { status: "partial", settled: false };
    heads.set(filePath, { size: info.size, mtimeMs: info.mtimeMs, ino: info.ino, head, final, readAtMs: now() });
    return { status: final ? "final" : "partial", head, settled: final };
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

  /** The session files of one agent that could be a pending reviewer's, and whether all were seen. */
  interface Discovery {
    candidates: FileCandidate[];
    /** What the heads read in this pass say, by path: a candidate, or `reject`. */
    verdicts: Map<string, FileCandidate | "reject">;
    /**
     * False while a relevant file is unread (budget) or its head is unfinished but may still turn
     * into a candidate. Heuristic links are only made from a complete set.
     */
    complete: boolean;
  }

  /**
   * Reads the heads of `paths`. `match` turns a head into a candidate, or says why not: `reject`
   * for good, `unknown` when the head lacks what would decide it.
   */
  async function discover<T extends { startedAtMs?: number }>(
    paths: string[],
    pending: Reviewer[],
    maxBytes: number,
    read: (fs: ActivityFs, filePath: string) => Promise<{ head?: T; final: boolean; failed?: boolean }>,
    match: (filePath: string, head: T) => Promise<FileCandidate | "reject">,
  ): Promise<Discovery> {
    let complete = true;
    const candidates: FileCandidate[] = [];
    const verdicts = new Map<string, FileCandidate | "reject">();
    const inWindow = (time: number | undefined) =>
      time === undefined ||
      pending.some(
        (reviewer) =>
          time - reviewer.startedAtMs >= -SESSION_FILE_START_WINDOW.beforeMs &&
          time - reviewer.startedAtMs <= SESSION_FILE_START_WINDOW.afterMs,
      );
    for (const { filePath, info } of await recentFiles(paths)) {
      const { status, head, settled } = await headOf(filePath, info, maxBytes, read);
      if (status === "unread") {
        complete = false;
        continue;
      }
      const matched = head ? await match(filePath, head) : undefined;
      if (matched) verdicts.set(filePath, matched);
      // A head still being written but already complete enough (session metadata, start time) is
      // a candidate; its model may come later, so it competes as unknown until then.
      if (matched && matched !== "reject") {
        candidates.push(matched);
        continue;
      }
      // Too little to judge yet: it could still become a competitor for a pending reviewer.
      if (status === "partial" && !settled && matched !== "reject" && inWindow(head?.startedAtMs)) {
        complete = false;
      }
    }
    return { candidates, verdicts, complete };
  }

  async function discoverCodex(pending: Reviewer[]): Promise<Discovery> {
    const paths: string[] = [];
    for (const directory of codexDayDirectories(codexHome, pending.map((reviewer) => reviewer.startedAtMs))) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        const parsed = parseRolloutName(name);
        // The name's local time is only a wide prefilter; the session metadata decides.
        const near =
          parsed &&
          pending.some((reviewer) => Math.abs(parsed.wallClockMs - reviewer.startedAtMs) <= WALL_CLOCK_SLACK_MS);
        if (near) paths.push(path.join(directory, name));
      }
    }
    const expected = await commit();
    return discover(paths, pending, CODEX_HEAD_BYTES, readCodexRolloutHead, async (filePath, head) => {
      if (!isExecRollout(head) || !(await checkoutMatcher.matches(head.cwd))) return "reject";
      // With the commit under review known, a rollout must name the same one: one without a
      // commit could be any `codex exec` in this checkout.
      if (expected && head.commit !== expected) return "reject";
      const sessionId = head.threadId ?? parseRolloutName(path.basename(filePath))?.threadId;
      if (!sessionId) return "reject";
      return { id: filePath, agent: "codex", startedAtMs: head.startedAtMs, model: head.model, sessionId };
    });
  }

  async function discoverClaude(pending: Reviewer[]): Promise<Discovery> {
    const paths: string[] = [];
    for (const directory of await claudeProjectDirectories(fs, claudeHome, await checkoutMatcher.paths())) {
      for (const name of (await fs.readdir(directory)) ?? []) {
        if (name.endsWith(".jsonl")) paths.push(path.join(directory, name));
      }
    }
    return discover(paths, pending, CLAUDE_HEAD_BYTES, readClaudeTranscriptHead, async (filePath, head) => {
      if (!head.cwd || JUDGE_DIRECTORY_PATTERN.test(head.cwd)) return "reject";
      // Reviewers run `claude -p`; an interactive session in the same checkout is not one.
      if (head.entrypoint === "cli" || !(await checkoutMatcher.matches(head.cwd))) return "reject";
      const sessionId = head.sessionId ?? path.basename(filePath, ".jsonl");
      return { id: filePath, agent: "claude-code", startedAtMs: head.startedAtMs, model: head.model, sessionId };
    });
  }

  /**
   * Works out every reviewer's link from the current evidence, strongest first: owner process (3),
   * then Entire's records by agent, model and start time (2), then session files (1, upgraded to 2
   * when Entire records the file's session). Links the evidence no longer supports are dropped.
   */
  async function relink(reviewers: Reviewer[], records: EntireSessionRecord[]): Promise<void> {
    const proposals = new Map<string, Proposal>();
    const claimedSessions = new Set<string>();
    const claimedPaths = new Set<string>();
    const claimed = (sessionId: string | undefined, transcriptPath: string | undefined) =>
      (sessionId !== undefined && claimedSessions.has(sessionId)) ||
      (transcriptPath !== undefined && claimedPaths.has(transcriptPath));
    // A session or session file goes to one reviewer only, strongest link first: a proposal whose
    // session or file another reviewer already claimed is refused. The file is the one the link
    // will follow, also when it is not in the evidence but kept from an earlier poll or found by
    // the session's id.
    const propose = async (reviewer: Reviewer, proposal: Proposal): Promise<boolean> => {
      if (claimed(proposal.sessionId, proposal.transcriptPath)) return false;
      const transcriptPath = proposal.transcriptPath ?? (await transcriptFor(reviewer, proposal));
      if (claimed(proposal.sessionId, transcriptPath)) return false;
      proposals.set(reviewer.key, { ...proposal, transcriptPath });
      if (proposal.sessionId) claimedSessions.add(proposal.sessionId);
      if (transcriptPath) claimedPaths.add(transcriptPath);
      return true;
    };
    /** The session file a link to this record would follow: the record's, else the one Entire's log names. */
    const pathOf = (record: EntireSessionRecord) => record.transcriptPath ?? log.sessions.get(record.sessionId)?.transcriptPath;
    const fromEntire = (record: EntireSessionRecord, strength: LinkStrength): Proposal => ({
      strength,
      linkedBy: "entire-session",
      sessionId: record.sessionId,
      transcriptPath: pathOf(record),
      record,
      model: record.model,
    });

    // 3: the session's owner is the reviewer's process (or, for Codex, its native child).
    for (const reviewer of reviewers) {
      const owned = records
        .filter((record) => ownedBy(reviewer, record) && !claimed(record.sessionId, pathOf(record)))
        .sort((a, b) => (b.startedAtMs ?? 0) - (a.startedAtMs ?? 0));
      for (const record of owned) if (await propose(reviewer, fromEntire(record, 3))) break;
    }

    // 2: a review session of the same agent and model that started just after the reviewer.
    const ownedPids = new Set(reviewers.flatMap((reviewer) => [...reviewer.pids]));
    const unlinked = () =>
      reviewers.filter((reviewer) => !proposals.has(reviewer.key) && Number.isFinite(reviewer.startedAtMs));
    const byTime = unlinked();
    if (byTime.length > 0) {
      const candidates = records
        .filter(
          (record) =>
            record.kind === REVIEW_SESSION_KIND &&
            startedDuringRun(record) &&
            (record.ownerPid === undefined || !ownedPids.has(record.ownerPid)) &&
            !claimed(record.sessionId, pathOf(record)),
        )
        .map((record) => ({
          id: record.sessionId,
          agent: record.agent,
          startedAtMs: record.ownerStartMs ?? record.startedAtMs,
          model: record.model,
          record,
        }));
      const assigned = assignByStartTime(
        byTime,
        candidates,
        ENTIRE_START_WINDOW,
        (reviewer, candidate) => !contradicts(reviewer, candidate.record),
      );
      for (const reviewer of byTime) {
        const candidate = candidates.find((entry) => entry.id === assigned.get(reviewer.key));
        if (candidate) await propose(reviewer, fromEntire(candidate.record, 2));
      }
    }

    // 1: session files, only from a complete pass over them, so a competitor is never missed.
    const recordOf = new Map(records.map((record) => [record.sessionId, record]));
    const fileProposal = (reviewer: Reviewer, file: { sessionId?: string; transcriptPath: string; model?: string }): Proposal => {
      const record = file.sessionId ? recordOf.get(file.sessionId) : undefined;
      if (record && startedDuringRun(record) && !contradicts(reviewer, record)) {
        return { ...fromEntire(record, 2), transcriptPath: file.transcriptPath, model: record.model ?? file.model, fileBacked: true };
      }
      return { strength: 1, linkedBy: "heuristic", ...file, fileBacked: true };
    };
    for (const agent of ["codex", "claude-code"] as const) {
      const group = unlinked().filter((reviewer) => normalizeAgentName(reviewer.agent) === agent);
      if (group.length === 0) continue;
      const discovery = agent === "codex" ? await discoverCodex(group) : await discoverClaude(group);
      const allowed = (reviewer: Reviewer, sessionId: string | undefined) =>
        !contradicts(reviewer, sessionId ? recordOf.get(sessionId) : undefined);
      if (discovery.complete) {
        const candidates = discovery.candidates.filter((candidate) => !claimed(candidate.sessionId, candidate.id));
        const assigned = assignByStartTime(group, candidates, SESSION_FILE_START_WINDOW, (reviewer, candidate) =>
          allowed(reviewer, candidate.sessionId),
        );
        for (const reviewer of group) {
          const candidate = candidates.find((entry) => entry.id === assigned.get(reviewer.key));
          if (candidate) {
            await propose(reviewer, fileProposal(reviewer, { sessionId: candidate.sessionId, transcriptPath: candidate.id, model: candidate.model }));
          }
        }
        continue;
      }
      // Not everything is read yet: keep earlier file links that nothing contradicts, add none.
      // That includes file links Entire's record of the same session upgraded: they still rest
      // on the file match, so a file read again that no longer matches (replaced by another
      // session's or commit's file) drops them.
      for (const reviewer of group) {
        const link = links.get(reviewer.key);
        if (!link?.fileBacked || !link.transcriptPath) continue;
        if (claimed(link.sessionId, link.transcriptPath) || !allowed(reviewer, link.sessionId)) continue;
        const verdict = discovery.verdicts.get(link.transcriptPath);
        const contradicted =
          verdict === "reject" ||
          (verdict !== undefined &&
            (verdict.sessionId !== link.sessionId || !pairable(reviewer, verdict, SESSION_FILE_START_WINDOW)));
        if (contradicted) continue;
        await propose(reviewer, fileProposal(reviewer, { sessionId: link.sessionId, transcriptPath: link.transcriptPath, model: link.model }));
      }
    }

    apply(reviewers, proposals);
  }

  /** Makes the links match the proposals, keeping what was read when a link points at the same session. */
  function apply(reviewers: Reviewer[], proposals: Map<string, Proposal>): void {
    // A poll that was running when the tracker closed changes nothing.
    if (closed) return;
    const keys = new Set(reviewers.map((reviewer) => reviewer.key));
    for (const key of [...links.keys()]) if (!keys.has(key)) links.delete(key);
    for (const reviewer of reviewers) {
      const proposal = proposals.get(reviewer.key);
      const existing = links.get(reviewer.key);
      if (!proposal) {
        links.delete(reviewer.key);
        continue;
      }
      const same =
        existing &&
        (existing.transcriptPath && proposal.transcriptPath
          ? existing.transcriptPath === proposal.transcriptPath
          : existing.sessionId !== undefined && existing.sessionId === proposal.sessionId);
      if (!existing || !same) {
        links.set(reviewer.key, newLink(proposal));
        continue;
      }
      existing.strength = proposal.strength;
      existing.linkedBy = proposal.linkedBy;
      existing.sessionId = proposal.sessionId ?? existing.sessionId;
      existing.transcriptPath ??= proposal.transcriptPath;
      existing.entire = proposal.record;
      existing.model = proposal.model ?? existing.model;
      existing.fileBacked = proposal.fileBacked === true;
    }
  }

  /**
   * The session file a proposal without one would follow: the one the reviewer's link to the same
   * session already follows, else the one found by the session's id.
   */
  async function transcriptFor(reviewer: Reviewer, proposal: Proposal): Promise<string | undefined> {
    const existing = links.get(reviewer.key);
    if (existing?.transcriptPath && existing.sessionId !== undefined && existing.sessionId === proposal.sessionId) {
      return existing.transcriptPath;
    }
    return findTranscript(proposal, reviewer);
  }

  /** Where a session's file is when Entire's record does not say. */
  async function findTranscript(proposal: Proposal, reviewer: Reviewer): Promise<string | undefined> {
    const sessionId = proposal.sessionId;
    if (!sessionId) return undefined;
    const fromLog = log.sessions.get(sessionId)?.transcriptPath;
    if (fromLog) return fromLog;
    const agent = normalizeAgentName(proposal.record?.agent ?? reviewer.agent);
    if (agent === "claude-code") {
      for (const directory of await claudeProjectDirectories(fs, claudeHome, await checkoutMatcher.paths())) {
        const filePath = path.join(directory, `${sessionId}.jsonl`);
        if ((await fs.stat(filePath))?.isFile) return filePath;
      }
    } else if (agent === "codex") {
      const times = [proposal.record?.startedAtMs, reviewer.startedAtMs].filter(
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
    // Links get their file in relink(), where each file goes to one reviewer only.
    if (!link?.transcriptPath) return;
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
    let entireEndedAtMs: number | undefined;
    if (link.entire && isEnded(link.entire)) {
      // Ended without a time: the first poll that saw it gives one, kept until a real time
      // arrives or the session resumes.
      const reported = link.entire.endedAtMs ?? logSession?.endedAtMs;
      if (reported === undefined) link.fallbackEndedAtMs ??= now();
      else link.fallbackEndedAtMs = undefined;
      entireEndedAtMs = reported ?? link.fallbackEndedAtMs;
    } else {
      link.fallbackEndedAtMs = undefined;
      entireEndedAtMs = logSession?.endedAtMs;
    }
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
    // After close() a running poll stops at its next step: it neither rebuilds links nor reports.
    const stopped = () => new Map<string, ReviewerActivityResult>();
    const reviewers = reviewersNow();
    await attempt(() => log.read(), undefined);
    if (closed) return stopped();
    const needsLink = reviewers.some((reviewer) => (links.get(reviewer.key)?.strength ?? 0) < 3);
    const records = await attempt(() => store.scan({ allowCli: needsLink }), []);
    const here: EntireSessionRecord[] = [];
    for (const record of records) {
      if (await attempt(() => checkoutMatcher.matches(record.worktreePath), false)) here.push(record);
    }
    if (closed) return stopped();
    discoveryBudget = { bytes: DISCOVERY_BYTES_PER_POLL, files: DISCOVERY_FILES_PER_POLL };
    await attempt(() => relink(reviewers, here), undefined);
    for (const reviewer of reviewers) {
      if (closed) return stopped();
      await attempt(() => follow(reviewer), undefined);
    }
    if (closed) return stopped();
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
