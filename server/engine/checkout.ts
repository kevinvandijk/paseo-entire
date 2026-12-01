import { createHash } from "node:crypto";
import { createReadStream as nodeCreateReadStream } from "node:fs";
import { lstat as nodeLstat, readlink as nodeReadlink } from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { gitEnvironment } from "../git";
import type { CommandRunner } from "./command";

/**
 * A fingerprint of a checkout, taken before and after a review to tell whether reviewers changed
 * it (Codex reviewers run with a workspace-write sandbox once a project is trusted): HEAD, and for
 * every path `git status` reports, its status, its staged blob and a fingerprint of what is on
 * disk. Entire's own files under `.entire/` (copied transcripts) are left out.
 *
 * A snapshot is bounded in time, in bytes read and by an abort signal. What it could not cover is
 * marked, so the comparison reports it as incomplete instead of as unchanged.
 */
export interface CheckoutState {
  head: string | null;
  /** Path → `<status>\0<index blob>\0<disk fingerprint>`; null when git status could not be read. */
  entries: Map<string, string> | null;
  /**
   * True when the snapshot could not cover every changed path (too many, some unreadable, or the
   * time or byte budget ran out), so an equal comparison is not proof that nothing changed.
   */
  incomplete: boolean;
  /** True when the snapshot was cut short by its abort signal or deadline. */
  interrupted?: boolean;
}

/** The file system calls a snapshot makes; replaceable in tests. */
export interface SnapshotFs {
  lstat: typeof nodeLstat;
  readlink: (file: string) => Promise<string>;
  createReadStream: typeof nodeCreateReadStream;
}

const nodeFs: SnapshotFs = { lstat: nodeLstat, readlink: (file) => nodeReadlink(file), createReadStream: nodeCreateReadStream };

export interface SnapshotOptions {
  maxEntries?: number;
  /** Most bytes read for content fingerprints across all paths. */
  maxBytes?: number;
  /** Most time the whole snapshot may take. */
  timeMs?: number;
  /** Stops the snapshot early (for example when the run is stopped). */
  signal?: AbortSignal;
  fs?: SnapshotFs;
}

const IGNORED_PREFIX = ".entire/";
export const MAX_ENTRIES = 2_000;
/** Larger files are fingerprinted by size and modification time instead of their content. */
const MAX_HASHED_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;
export const SNAPSHOT_TIME_MS = 30_000;
/** Marks a path whose disk state could not be read or was not read within the budget. */
const UNREADABLE = "?";
const SEPARATOR = "\0";

/** Paths and statuses from `git status --porcelain=v1 -z`, skipping rename sources. */
export function porcelainEntries(output: string): { status: string; path: string }[] {
  const records = output.split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string;
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    entries.push({ status, path: record.slice(3) });
    // Renames and copies are followed by their source path.
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return entries;
}

/** Staged blob ids from `git diff --cached --no-renames --raw -z --abbrev=40`. */
export function stagedBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  const records = output.split("\0");
  for (let index = 0; index + 1 < records.length; index += 2) {
    const meta = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) \S+$/.exec(records[index] as string);
    if (meta) blobs.set(records[index + 1] as string, meta[1] as string);
  }
  return blobs;
}

export interface Budget {
  deadline: number;
  bytesLeft: number;
  signal?: AbortSignal;
}

/** Cancelled or out of time: nothing more should start. */
function interrupted(budget: Budget): boolean {
  return budget.signal?.aborted === true || performance.now() >= budget.deadline;
}

function budgetSpent(budget: Budget): boolean {
  return interrupted(budget) || budget.bytesLeft <= 0;
}

const CUT_SHORT = Symbol("cut short");

/** The longest delay `setTimeout` honours; larger values (and Infinity) fire after 1 ms. */
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

/** A timer for the budget's deadline, or none when the deadline is infinite. */
function deadlineTimer(budget: Budget, onDeadline: () => void): ReturnType<typeof setTimeout> | undefined {
  if (!Number.isFinite(budget.deadline)) return undefined;
  return setTimeout(onDeadline, Math.min(MAX_TIMER_DELAY_MS, Math.max(0, budget.deadline - performance.now())));
}

/**
 * Waits for one step, but no longer than the budget's deadline and not past its abort signal. The
 * listener and timer are in place before the wait, so a cancellation during the step ends it.
 */
function withinBudget<T>(step: Promise<T>, budget: Budget): Promise<T | typeof CUT_SHORT> {
  if (interrupted(budget)) {
    step.catch(() => {});
    return Promise.resolve(CUT_SHORT);
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (settle: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      budget.signal?.removeEventListener("abort", stop);
      settle();
    };
    const stop = () => finish(() => resolve(CUT_SHORT));
    const timer = deadlineTimer(budget, stop);
    budget.signal?.addEventListener("abort", stop, { once: true });
    step.then(
      (value) => finish(() => resolve(value)),
      (error: unknown) => finish(() => reject(error)),
    );
  });
}

/**
 * The SHA-256 of a file's first `size` bytes (its size when it was examined, so a file that grows
 * while it is read is not followed), or null when the budget ran out first.
 */
function hashFile(file: string, size: number, budget: Budget, fs: SnapshotFs): Promise<string | null> {
  if (size > budget.bytesLeft || interrupted(budget)) return Promise.resolve(null);
  const hash = createHash("sha256");
  if (size === 0) return Promise.resolve(hash.digest("hex"));
  return new Promise((resolve) => {
    let settled = false;
    const stream = fs.createReadStream(file, { start: 0, end: size - 1 });
    const done = (value: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      budget.signal?.removeEventListener("abort", stop);
      stream.destroy();
      resolve(value);
    };
    const stop = () => done(null);
    const timer = deadlineTimer(budget, stop);
    budget.signal?.addEventListener("abort", stop, { once: true });
    stream.on("data", (chunk) => {
      budget.bytesLeft -= chunk.length;
      hash.update(chunk);
      if (budget.bytesLeft < 0) done(null);
    });
    stream.on("end", () => done(hash.digest("hex")));
    stream.on("error", () => done(null));
  });
}

/**
 * What is on disk at a path: a symlink by its target (not the file it points to), a file by its
 * content, a missing path as such. Failures and an exhausted budget affect only this path.
 */
export async function diskFingerprint(file: string, budget?: Budget, fs: SnapshotFs = nodeFs): Promise<string> {
  const limits = budget ?? { deadline: Number.POSITIVE_INFINITY, bytesLeft: Number.POSITIVE_INFINITY };
  try {
    // Every step is bounded by the deadline and the signal, and nothing starts after either.
    const info = await withinBudget(fs.lstat(file), limits);
    if (info === CUT_SHORT || interrupted(limits)) return UNREADABLE;
    if (info.isSymbolicLink()) {
      const target = await withinBudget(fs.readlink(file), limits);
      return target === CUT_SHORT ? UNREADABLE : `link:${target}`;
    }
    if (info.isDirectory()) return "directory";
    if (!info.isFile()) return `other:${info.mode}`;
    if (info.size > MAX_HASHED_FILE_BYTES) return `large:${info.size}:${info.mtimeMs}`;
    const hash = await hashFile(file, info.size, limits, fs);
    return hash === null ? UNREADABLE : `file:${hash}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : UNREADABLE;
  }
}

export async function snapshotCheckout(
  run: CommandRunner,
  cwd: string,
  options: SnapshotOptions = {},
): Promise<CheckoutState> {
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const budget: Budget = {
    deadline: performance.now() + (options.timeMs ?? SNAPSHOT_TIME_MS),
    bytesLeft: options.maxBytes ?? MAX_SNAPSHOT_BYTES,
    signal: options.signal,
  };
  const gitOptions = () => ({
    cwd,
    env: gitEnvironment(),
    timeoutMs: Math.max(1, Math.round(budget.deadline - performance.now())),
    maxOutputBytes: 8 * 1024 * 1024,
    signal: options.signal,
  });
  if (interrupted(budget)) return { head: null, entries: null, incomplete: true, interrupted: true };
  const [head, status, staged] = await Promise.all([
    run(["git", "rev-parse", "HEAD"], gitOptions()),
    run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], gitOptions()),
    run(["git", "diff", "--cached", "--no-renames", "--raw", "-z", "--abbrev=40"], gitOptions()),
  ]);
  const headValue = head.exitCode === 0 ? head.stdout.trim() : null;
  if (interrupted(budget)) return { head: headValue, entries: null, incomplete: true, interrupted: true };
  if (status.exitCode !== 0 || status.truncated) return { head: headValue, entries: null, incomplete: true };

  const all = porcelainEntries(status.stdout).filter((entry) => !entry.path.startsWith(IGNORED_PREFIX));
  const listed = all.slice(0, maxEntries);
  const stagedOk = staged.exitCode === 0 && !staged.truncated;
  const blobs = stagedOk ? stagedBlobs(staged.stdout) : new Map<string, string>();
  let incomplete = all.length > listed.length || !stagedOk;

  const fs = options.fs ?? nodeFs;
  const entries = new Map<string, string>();
  for (const entry of listed) {
    // Content fingerprints catch edits to files that were already modified before the review.
    // Paths not examined because of the budget, the deadline or Stop are marked unknown.
    const disk = budgetSpent(budget) ? UNREADABLE : await diskFingerprint(path.join(cwd, entry.path), budget, fs);
    if (disk === UNREADABLE) incomplete = true;
    entries.set(entry.path, [entry.status, blobs.get(entry.path) ?? "-", disk].join(SEPARATOR));
  }
  return { head: headValue, entries, incomplete, ...(interrupted(budget) ? { interrupted: true } : {}) };
}

export interface CheckoutChange {
  headBefore?: string;
  headAfter?: string;
  changedPaths: string[];
  /** Some paths could not be compared: the checkout may have changed in ways not listed. */
  incomplete?: boolean;
  /** A snapshot was cut short (by Stop or its deadline) rather than unable to read something. */
  interrupted?: boolean;
}

/**
 * Whether two entries for a path can be compared: when git's view (status and staged blob) is
 * the same and one side's disk state is unknown, the path may or may not have changed.
 */
function comparable(before: string, after: string): boolean {
  const left = before.split(SEPARATOR);
  const right = after.split(SEPARATOR);
  if (left.length !== 3 || right.length !== 3) return true;
  const sameGitView = left[0] === right[0] && left[1] === right[1];
  return !(sameGitView && (left[2] === UNREADABLE || right[2] === UNREADABLE));
}

/**
 * How the checkout changed. Null only when both snapshots were complete and equal; otherwise the
 * definite changes, with `incomplete` when part of the checkout could not be compared.
 */
export function compareCheckouts(before: CheckoutState, after: CheckoutState): CheckoutChange | null {
  const headMoved = before.head !== null && after.head !== null && before.head !== after.head;
  const changedPaths: string[] = [];
  let incomplete = before.incomplete || after.incomplete || !before.entries || !after.entries;
  // HEAD read in only one snapshot (a failed read, or a branch left unborn): whether it moved is
  // unknown. Unreadable in both (no commits yet) compares as equal.
  if ((before.head === null) !== (after.head === null)) incomplete = true;
  const cutShort = before.interrupted === true || after.interrupted === true;
  if (before.entries && after.entries) {
    for (const [file, value] of after.entries) {
      const previous = before.entries.get(file);
      if (previous === undefined) {
        changedPaths.push(file);
      } else if (!comparable(previous, value)) {
        incomplete = true;
      } else if (previous !== value) {
        changedPaths.push(file);
      }
    }
    for (const file of before.entries.keys()) {
      if (!after.entries.has(file)) changedPaths.push(file);
    }
  }
  if (!headMoved && changedPaths.length === 0 && !incomplete) return null;
  return {
    ...(headMoved ? { headBefore: before.head as string, headAfter: after.head as string } : {}),
    changedPaths: changedPaths.sort(),
    ...(incomplete ? { incomplete } : {}),
    ...(cutShort ? { interrupted: true } : {}),
  };
}
