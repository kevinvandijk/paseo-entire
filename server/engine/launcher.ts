import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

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
  /** New complete lines since the last call; `final` also returns a trailing partial line. */
  readOutput(final?: boolean): Promise<OutputLines>;
  /** Removes the output files. */
  dispose(): Promise<void>;
}

export type Launcher = (spec: LaunchSpec) => Promise<LaunchedReview>;

/** Most a run reads from each stream; later output is dropped. */
export const MAX_STREAM_BYTES = 8 * 1024 * 1024;
const READ_CHUNK_BYTES = 256 * 1024;

class LogTail {
  private offset = 0;
  private partial = "";

  constructor(private readonly file: string) {}

  async read(final: boolean): Promise<string[]> {
    let text = "";
    if (this.offset < MAX_STREAM_BYTES) {
      const handle = await open(this.file, "r").catch(() => undefined);
      if (handle) {
        try {
          for (;;) {
            const room = Math.min(READ_CHUNK_BYTES, MAX_STREAM_BYTES - this.offset);
            if (room <= 0) break;
            const buffer = Buffer.alloc(room);
            const { bytesRead } = await handle.read(buffer, 0, room, this.offset);
            if (bytesRead === 0) break;
            this.offset += bytesRead;
            text += buffer.subarray(0, bytesRead).toString("utf8");
            if (bytesRead < room) break;
          }
        } finally {
          await handle.close();
        }
      }
    }
    const combined = this.partial + text;
    const lines = combined.split("\n");
    this.partial = lines.pop() ?? "";
    if (final && this.partial !== "") {
      lines.push(this.partial);
      this.partial = "";
    }
    return lines;
  }
}

export const launchReview: Launcher = async (spec) => {
  const [program, ...args] = spec.argv;
  if (!program) throw new Error("The review command is empty.");
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-entire-run-"));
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

  const exited = new Promise<ExitInfo>((resolve) => {
    let settled = false;
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode: null, signal: null, startError: error.message });
    });
    child.on("exit", (code, signal) => {
      if (settled) return;
      settled = true;
      resolve({ exitCode: code, signal });
    });
  });

  const stdout = new LogTail(stdoutFile);
  const stderr = new LogTail(stderrFile);
  return {
    pid: child.pid,
    exited,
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

/**
 * Ends a review: its process group first, then every process seen in its tree (reviewers can
 * start their own groups). SIGTERM, then SIGKILL for what is left after the grace period.
 */
export async function stopProcessTree(options: {
  rootPid: number;
  treePids: () => Promise<number[]>;
  signal: Signaller;
  isAlive: (pid: number) => boolean;
  graceMs: number;
  sleep: (ms: number) => Promise<void>;
}): Promise<void> {
  const pids = new Set([options.rootPid, ...(await options.treePids())]);
  options.signal(-options.rootPid, "SIGTERM");
  for (const pid of pids) options.signal(pid, "SIGTERM");

  const deadline = options.graceMs;
  for (let waited = 0; waited < deadline; waited += 250) {
    if ([...pids].every((pid) => !options.isAlive(pid))) return;
    await options.sleep(250);
  }
  for (const pid of await options.treePids()) pids.add(pid);
  options.signal(-options.rootPid, "SIGKILL");
  for (const pid of pids) if (options.isAlive(pid)) options.signal(pid, "SIGKILL");
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
