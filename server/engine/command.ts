import { spawn } from "node:child_process";

/** The outcome of a short command run to completion (checks, status command, `ps`, git). */
export interface CommandResult {
  /** Null when the process ended by a signal, did not start, or timed out. */
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** True when the command was ended through `signal`. */
  aborted: boolean;
  /** True when output beyond `maxOutputBytes` was dropped. */
  truncated: boolean;
  /** Set when the program could not be started (for example ENOENT). */
  startError?: string;
}

export interface CommandOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Per stream. */
  maxOutputBytes?: number;
  /** Ends the command (its whole process group) when aborted. */
  signal?: AbortSignal;
}

export type CommandRunner = (argv: readonly string[], options: CommandOptions) => Promise<CommandResult>;

const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;

/**
 * Runs argv directly (never through a shell) with stdin closed, collects capped output, and kills
 * the whole process group when the timeout passes.
 */
export const runCommand: CommandRunner = (argv, options) =>
  new Promise((resolve) => {
    const [program, ...args] = argv;
    if (!program) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "",
        timedOut: false,
        aborted: false,
        truncated: false,
        startError: "No program given.",
      });
      return;
    }
    const limit = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const sizes = { stdout: 0, stderr: 0 };
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let settled = false;

    const child = spawn(program, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    const collect = (stream: "stdout" | "stderr", chunks: Buffer[]) => (chunk: Buffer) => {
      const room = limit - sizes[stream];
      if (room <= 0) {
        truncated = true;
        return;
      }
      const kept = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (kept.length < chunk.length) truncated = true;
      chunks.push(kept);
      sizes[stream] += kept.length;
    };
    child.stdout?.on("data", collect("stdout", stdout));
    child.stderr?.on("data", collect("stderr", stderr));

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid);
    }, options.timeoutMs);
    const abort = () => {
      aborted = true;
      killGroup(child.pid);
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });

    const finish = (result: Partial<CommandResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      resolve({
        exitCode: null,
        signal: null,
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        timedOut,
        aborted,
        truncated,
        ...result,
      });
    };

    child.on("error", (error) => finish({ startError: error.message }));
    child.on("close", (code, signal) =>
      finish({ exitCode: timedOut || aborted ? null : code, signal: signal ?? null }),
    );
  });

function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** First non-empty line of a command's stderr, or its start error, for messages. */
export function commandFailureReason(result: CommandResult): string {
  if (result.startError) return result.startError;
  if (result.timedOut) return "timed out";
  if (result.aborted) return "stopped";
  const line = result.stderr
    .split("\n")
    .map((entry) => entry.trim())
    .find((entry) => entry !== "");
  if (line) return line;
  return result.signal ? `ended by ${result.signal}` : `exit code ${result.exitCode}`;
}
