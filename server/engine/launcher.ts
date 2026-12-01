import { spawn } from "node:child_process";
import { closeSync, openSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { type ProcessIdentity, type ProcessInfo, ProcessTree } from "./processes";

/**
 * Starts a review command directly (never through a shell) in its own process group, with stdin
 * closed and stdout/stderr written to files that are read incrementally. Files instead of pipes
 * keep the review alive and able to write its results when the plugin process stops or reloads;
 * the review then shows up as a run detected outside the plugin.
 */

export interface LaunchSpec {
  argv: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface ExitInfo {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  /** Set when the program could not be started. */
  startError?: string;
}

export interface OutputLines {
  stdout: string[];
  stderr: string[];
}

export interface LaunchedReview {
  pid: number | undefined;
  /** Resolves when the process ended (or failed to start). */
  exited: Promise<ExitInfo>;
  /**
   * True as soon as the process was reaped. Until then its pid (and process group id) cannot
   * belong to another process.
   */
  hasExited(): boolean;
  /** New complete lines since the last call; `final` also returns a trailing partial line. */
  readOutput(final?: boolean): Promise<OutputLines>;
  /** Removes the output files. */
  dispose(): Promise<void>;
}

export type Launcher = (spec: LaunchSpec) => Promise<LaunchedReview>;

const READ_CHUNK_BYTES = 256 * 1024;
/** Most read in one live pass; the rest is read on the next one. */
export const MAX_READ_BYTES = 4 * 1024 * 1024;
/** When further behind than this, skip ahead to the last `TAIL_BYTES` (the summary is at the end). */
export const MAX_BACKLOG_BYTES = 16 * 1024 * 1024;
export const TAIL_BYTES = 1024 * 1024;
/** Longer lines are cut, so one unterminated line cannot grow without bound. */
export const MAX_LINE_CHARS = 64 * 1024;

/**
 * Reads a growing log file incrementally. Nothing is retained beyond the current partial line:
 * output of any size is consumed and parsed, and only the parser keeps (bounded) results.
 */
export class LogTail {
  private offset = 0;
  private partial = "";
  private skipToNewline = false;
  /** Keeps a UTF-8 character that is split across two reads intact. */
  private decoder = new StringDecoder("utf8");

  constructor(private readonly file: string) {}

  async read(final: boolean): Promise<string[]> {
    let text = "";
    const handle = await open(this.file, "r").catch(() => undefined);
    if (handle) {
      try {
        const { size } = await handle.stat();
        if (size - this.offset > MAX_BACKLOG_BYTES) {
          this.offset = size - TAIL_BYTES;
          this.partial = "";
          this.skipToNewline = true;
          this.decoder = new StringDecoder("utf8");
        }
        const budget = final ? Number.POSITIVE_INFINITY : MAX_READ_BYTES;
        let read = 0;
        while (read < budget) {
          const room = Math.min(READ_CHUNK_BYTES, budget - read);
          const buffer = Buffer.alloc(room);
          const { bytesRead } = await handle.read(buffer, 0, room, this.offset);
          if (bytesRead === 0) break;
          this.offset += bytesRead;
          read += bytesRead;
          text += this.decoder.write(buffer.subarray(0, bytesRead));
          if (bytesRead < room) break;
        }
      } finally {
        await handle.close();
      }
    }
    if (final) text += this.decoder.end();
    let combined = this.partial + text;
    if (this.skipToNewline) {
      const newline = combined.indexOf("\n");
      if (newline === -1) {
        this.partial = "";
        return [];
      }
      combined = combined.slice(newline + 1);
      this.skipToNewline = false;
    }
    const parts = combined.split("\n");
    this.partial = parts.pop() ?? "";
    const lines = parts.map((line) => (line.length > MAX_LINE_CHARS ? line.slice(0, MAX_LINE_CHARS) : line));
    if (this.partial.length > MAX_LINE_CHARS) {
      lines.push(this.partial.slice(0, MAX_LINE_CHARS));
      this.partial = "";
      this.skipToNewline = true;
    }
    if (final && this.partial !== "") {
      lines.push(this.partial);
      this.partial = "";
    }
    return lines;
  }
}

export const RUN_DIRECTORY_PREFIX = "paseo-entire-run-";
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;

/** Written next to a run's output: the review process that writes it. */
const OWNER_FILE = "owner.json";

/** Whether the process that started at about `launchedAtMs` with this pid still runs. */
export type OwnerCheck = (pid: number, launchedAtMs: number) => Promise<boolean>;

/**
 * Removes output directories of runs that ended without cleaning up (for example when the plugin
 * reloaded during a run): those whose files have not changed for a day and whose review process
 * is gone. A review that is still running (quiet for a day) keeps its output.
 */
export async function sweepRunDirectories(
  options: { root?: string; nowMs?: number; isOwnerRunning?: OwnerCheck } = {},
): Promise<string[]> {
  const root = options.root ?? tmpdir();
  const nowMs = options.nowMs ?? Date.now();
  const removed: string[] = [];
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!name.startsWith(RUN_DIRECTORY_PREFIX)) continue;
    const directory = path.join(root, name);
    try {
      let newest = (await stat(directory)).mtimeMs;
      for (const file of await readdir(directory)) {
        newest = Math.max(newest, (await stat(path.join(directory, file))).mtimeMs);
      }
      if (nowMs - newest < ABANDONED_AFTER_MS) continue;
      if (options.isOwnerRunning) {
        const owner = await readFile(path.join(directory, OWNER_FILE), "utf8")
          .then((text) => JSON.parse(text) as { pid?: unknown; launchedAtMs?: unknown })
          .catch(() => undefined);
        if (owner && typeof owner.pid === "number" && typeof owner.launchedAtMs === "number") {
          // When the check fails, keep the output rather than delete a live review's files.
          const running = await options.isOwnerRunning(owner.pid, owner.launchedAtMs).catch(() => true);
          if (running) continue;
        }
      }
      await rm(directory, { recursive: true, force: true });
      removed.push(directory);
    } catch {
      // Gone, or not ours to read.
    }
  }
  return removed;
}

export const launchReview: Launcher = async (spec) => {
  const [program, ...args] = spec.argv;
  if (!program) throw new Error("The review command is empty.");
  const directory = await mkdtemp(path.join(tmpdir(), RUN_DIRECTORY_PREFIX));
  const stdoutFile = path.join(directory, "stdout.log");
  const stderrFile = path.join(directory, "stderr.log");
  const descriptors: number[] = [];
  const launchedAtMs = Date.now();

  let child;
  try {
    const stdoutFd = openSync(stdoutFile, "a");
    descriptors.push(stdoutFd);
    const stderrFd = openSync(stderrFile, "a");
    descriptors.push(stderrFd);
    child = spawn(program, args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["ignore", stdoutFd, stderrFd],
      detached: true,
    });
  } catch (error) {
    for (const fd of descriptors.splice(0)) closeSync(fd);
    rmSync(directory, { recursive: true, force: true });
    throw error;
  } finally {
    for (const fd of descriptors) closeSync(fd);
  }
  if (child.pid !== undefined) {
    try {
      writeFileSync(path.join(directory, OWNER_FILE), JSON.stringify({ pid: child.pid, launchedAtMs }));
    } catch {
      // Without it the sweep falls back to the age check.
    }
  }
  // Do not keep the plugin process alive for the review.
  child.unref();

  let reaped = false;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.on("error", (error) => {
      if (reaped) return;
      reaped = true;
      resolve({ exitCode: null, signal: null, startError: error.message });
    });
    child.on("exit", (code, signal) => {
      if (reaped) return;
      reaped = true;
      resolve({ exitCode: code, signal });
    });
  });

  const stdout = new LogTail(stdoutFile);
  const stderr = new LogTail(stderrFile);
  return {
    pid: child.pid,
    exited,
    hasExited: () => reaped,
    async readOutput(final = false) {
      return { stdout: await stdout.read(final), stderr: await stderr.read(final) };
    },
    async dispose() {
      await rm(directory, { recursive: true, force: true });
    },
  };
};

export type Signaller = (pid: number, signal: NodeJS.Signals) => void;

export const signalProcess: Signaller = (pid, signal) => {
  try {
    process.kill(pid, signal);
  } catch {
    // Gone already, or not ours.
  }
};

export interface StopOptions {
  rootPid?: number;
  /**
   * True while the engine still holds the unreaped root child. Only then is the root's pid (and
   * its process group id) guaranteed to be the run's, so only then is the group signalled.
   */
  ownsRoot: () => boolean;
  /** Process identities to end: everything seen in the run's tree. */
  known: () => Iterable<ProcessIdentity>;
  /**
   * A fresh process listing, to pick up descendants of the owned root that were never observed.
   * Only processes whose parent chain leads to the root are adopted, and only when the root was
   * still owned after the listing finished.
   */
  listProcesses?: () => Promise<ProcessInfo[]>;
  /** The root's start time, when known, to check it is the same process in the listing. */
  rootStartedAtMs?: number;
  /** One process's start time right now (null when gone); used right before each signal. */
  processStart: (pid: number) => Promise<number | null>;
  signal: Signaller;
  graceMs: number;
  pollMs?: number;
  sleep: (ms: number) => Promise<void>;
  /** A monotonic clock in ms; every wait and process check counts against its deadlines. */
  now?: () => number;
  /** Most time one signalling pass may take (default `SIGNAL_PASS_MS`). */
  signalPassMs?: number;
}

/** Most time one signalling pass (checking each pid before signalling it) may take. */
export const SIGNAL_PASS_MS = 5_000;

export interface StopResult {
  /** Processes of the run still running at the end. */
  survivors: number[];
  /** Processes whose state could not be checked, so they may still run. */
  unconfirmed: number[];
  /**
   * True when the root's descendants could not be listed: processes the run never observed may
   * still run, so an empty target set is not proof that everything ended.
   */
  discoveryFailed: boolean;
}

/**
 * Ends a review's process tree without ever signalling a process that is not the run's:
 *
 * - The process group is signalled only while the engine holds the unreaped root child.
 * - Any other pid is signalled only right after a fresh check that the process with that pid has
 *   the start time recorded for it; a reused pid has another start time and is left alone. No
 *   signal is ever sent from an earlier snapshot.
 * - A pid that cannot be checked is not signalled, and is reported as unconfirmed.
 *
 * SIGTERM first, SIGKILL for what is left after the grace period, then a bounded wait.
 */
export async function stopProcessTree(options: StopOptions): Promise<StopResult> {
  const poll = options.pollMs ?? 250;
  const now = options.now ?? (() => performance.now());
  const targets = new Map<number, number>();
  const unconfirmed = new Set<number>();
  let discoveryFailed = false;
  for (const identity of options.known()) targets.set(identity.pid, identity.startedAtMs);

  const discover = async () => {
    const rootPid = options.rootPid;
    if (!options.listProcesses || rootPid === undefined || !options.ownsRoot()) return;
    let processes: ProcessInfo[];
    try {
      processes = await options.listProcesses();
    } catch {
      discoveryFailed = true;
      return;
    }
    // If the root was reaped while listing, its pid may already describe another process: the
    // listing is unusable, and unobserved descendants may still run.
    if (!options.ownsRoot()) {
      discoveryFailed = true;
      return;
    }
    const tree = new ProcessTree(processes);
    const root = tree.get(rootPid);
    if (!root || (options.rootStartedAtMs !== undefined && root.startedAtMs !== options.rootStartedAtMs)) {
      discoveryFailed = true;
      return;
    }
    discoveryFailed = false;
    for (const info of tree.descendants(rootPid)) {
      if (!targets.has(info.pid)) targets.set(info.pid, info.startedAtMs);
    }
  };

  /** One process check, bounded by the deadline; "unknown" when it failed or ran out of time. */
  const check = async (pid: number, deadline: number): Promise<number | null | "unknown"> => {
    const remaining = deadline - now();
    if (remaining <= 0) return "unknown";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"unknown">((resolve) => {
      timer = setTimeout(() => resolve("unknown"), remaining);
    });
    try {
      return await Promise.race([options.processStart(pid).catch(() => "unknown" as const), timeout]);
    } finally {
      clearTimeout(timer);
    }
  };

  /** Rechecks each target; signals it right after a successful check when `signal` is given. */
  const sweep = async (deadline: number, signal?: NodeJS.Signals) => {
    for (const [pid, startedAtMs] of [...targets]) {
      const current = await check(pid, deadline);
      if (current === "unknown") {
        unconfirmed.add(pid);
        continue;
      }
      unconfirmed.delete(pid);
      if (current !== startedAtMs) {
        // Gone, or the pid now belongs to another process.
        targets.delete(pid);
        continue;
      }
      if (signal) options.signal(pid, signal);
    }
  };

  const signalAll = async (signal: NodeJS.Signals) => {
    await discover();
    if (options.rootPid !== undefined && options.ownsRoot()) options.signal(-options.rootPid, signal);
    await sweep(now() + (options.signalPassMs ?? SIGNAL_PASS_MS), signal);
  };

  const waitForEnd = async (budgetMs: number): Promise<boolean> => {
    const deadline = now() + budgetMs;
    for (let waited = 0; waited < budgetMs && now() < deadline; waited += poll) {
      await options.sleep(Math.min(poll, Math.max(0, deadline - now())));
      await sweep(deadline);
      if (targets.size === 0 && unconfirmed.size === 0 && !options.ownsRoot()) return true;
    }
    return false;
  };

  await signalAll("SIGTERM");
  if (await waitForEnd(options.graceMs)) return { survivors: [], unconfirmed: [], discoveryFailed };
  await signalAll("SIGKILL");
  await waitForEnd(Math.max(poll * 8, 2_000));
  const survivors = [...targets.keys()].filter((pid) => !unconfirmed.has(pid));
  if (options.rootPid !== undefined && options.ownsRoot() && !survivors.includes(options.rootPid)) {
    survivors.push(options.rootPid);
  }
  return { survivors, unconfirmed: [...unconfirmed], discoveryFailed };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
