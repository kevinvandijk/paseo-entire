import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, open, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProcessIdentity, ProcessTree } from "./processes";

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
          text += buffer.subarray(0, bytesRead).toString("utf8");
          if (bytesRead < room) break;
        }
      } finally {
        await handle.close();
      }
    }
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

/**
 * Removes output directories of runs that ended without cleaning up (for example when the plugin
 * reloaded during a run): those whose files have not changed for a day.
 */
export async function sweepRunDirectories(options: { root?: string; nowMs?: number } = {}): Promise<string[]> {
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
  const stdoutFd = openSync(stdoutFile, "a");
  const stderrFd = openSync(stderrFile, "a");

  let child;
  try {
    child = spawn(program, args, {
      cwd: spec.cwd,
      env: spec.env,
      stdio: ["ignore", stdoutFd, stderrFd],
      detached: true,
    });
  } finally {
    closeSync(stdoutFd);
    closeSync(stderrFd);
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
  rootPid: number;
  /** True once the root was reaped; until then its pid and group id are safe to signal. */
  rootExited: () => boolean;
  /** Every process identity seen in the run's tree so far. */
  known: () => Iterable<ProcessIdentity>;
  /** A fresh process snapshot. */
  snapshot: () => Promise<ProcessTree>;
  signal: Signaller;
  graceMs: number;
  pollMs?: number;
  sleep: (ms: number) => Promise<void>;
}

/**
 * Ends a review's process tree: the root's process group while the root is ours and alive, and
 * every process seen in the tree. Reviewers can start their own groups and outlive the root.
 * A pid is only signalled after a fresh snapshot confirms it is the same process (same start
 * time), right before each signal, so a reused pid is never hit. SIGTERM first, SIGKILL for
 * what is left after the grace period. Returns the pids that were still running at the end.
 */
export async function stopProcessTree(options: StopOptions): Promise<{ survivors: number[] }> {
  const poll = options.pollMs ?? 250;
  const targets = new Map<number, number>();

  const refresh = async (): Promise<ProcessTree> => {
    const tree = await options.snapshot();
    for (const identity of options.known()) {
      if (tree.isRunning(identity)) targets.set(identity.pid, identity.startedAtMs);
    }
    const root = tree.get(options.rootPid);
    if (!options.rootExited() && root) {
      targets.set(root.pid, root.startedAtMs);
      for (const info of tree.descendants(options.rootPid)) targets.set(info.pid, info.startedAtMs);
    }
    for (const [pid, startedAtMs] of targets) {
      if (!tree.isRunning({ pid, startedAtMs })) targets.delete(pid);
    }
    return tree;
  };

  const send = async (signal: NodeJS.Signals) => {
    const tree = await refresh();
    if (!options.rootExited()) options.signal(-options.rootPid, signal);
    for (const [pid, startedAtMs] of targets) {
      if (tree.isRunning({ pid, startedAtMs })) options.signal(pid, signal);
    }
  };

  const settled = async (budgetMs: number): Promise<boolean> => {
    for (let waited = 0; waited < budgetMs; waited += poll) {
      await options.sleep(poll);
      await refresh();
      if (targets.size === 0 && options.rootExited()) return true;
    }
    return false;
  };

  await send("SIGTERM");
  if (await settled(options.graceMs)) return { survivors: [] };
  await send("SIGKILL");
  await settled(Math.max(poll * 8, 2_000));
  return { survivors: [...targets.keys()] };
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
