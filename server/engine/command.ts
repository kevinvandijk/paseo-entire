import { execFileSync, spawn } from "node:child_process";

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
/** After the process exited, how long to wait for its output streams to close. */
export const SETTLE_AFTER_EXIT_MS = 1_000;
/** After a timeout or abort, how long the result may still take. */
export const SETTLE_AFTER_KILL_MS = 2_000;

/**
 * Runs argv directly (never through a shell) with stdin closed and collects capped output. On a
 * timeout or abort it kills the command's descendants and process group. It always settles in
 * bounded time: a descendant that keeps the output pipes open (for example one started in its
 * own group) cannot keep the result pending.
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

    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const settleWithin = (ms: number) => {
      if (settleTimer || settled) return;
      settleTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          exitCode: timedOut || aborted ? null : (exitInfo?.code ?? null),
          signal: exitInfo?.signal ?? null,
        });
      }, ms);
    };
    const kill = () => {
      // Only while the child is unreaped are its pid and group ours. Reaping happens on the event
      // loop, so it cannot happen during the synchronous cleanup.
      if (!exitInfo && child.pid !== undefined) killCommandTree(child.pid);
      settleWithin(SETTLE_AFTER_KILL_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, options.timeoutMs);
    const abort = () => {
      aborted = true;
      kill();
    };
    if (options.signal?.aborted) abort();
    else options.signal?.addEventListener("abort", abort, { once: true });

    const finish = (result: Partial<CommandResult>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (settleTimer) clearTimeout(settleTimer);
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
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      settleWithin(SETTLE_AFTER_EXIT_MS);
    });
    child.on("close", (code, signal) =>
      finish({ exitCode: timedOut || aborted ? null : code, signal: signal ?? null }),
    );
  });

const PS_ENV = { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" };

export type SyncPs = (args: string[]) => string | null;

/** Synchronous `ps` call; null when it fails. */
const psSync: SyncPs = (args) => {
  try {
    return execFileSync("ps", args, { env: PS_ENV, timeout: 1_000, maxBuffer: 8 * 1024 * 1024, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (error) {
    // ps exits 1 when a single -p pid does not exist; its output is still meaningful.
    const stdout = (error as { stdout?: unknown }).stdout;
    return typeof stdout === "string" ? stdout : null;
  }
};

/** Descendants of `pid` outside its process group, with their lstart text, from one listing. */
function descendantsOutsideGroup(pid: number, ps: SyncPs): { pid: number; lstart: string }[] {
  const output = ps(["-A", "-o", "pid=,ppid=,pgid=,lstart="]);
  if (output === null) return [];
  const rows = new Map<number, { ppid: number; pgid: number; lstart: string }>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (match) rows.set(Number(match[1]), { ppid: Number(match[2]), pgid: Number(match[3]), lstart: match[4] as string });
  }
  const found: { pid: number; lstart: string }[] = [];
  const queue = [pid];
  const seen = new Set(queue);
  while (queue.length > 0) {
    const parent = queue.shift() as number;
    for (const [candidate, row] of rows) {
      if (row.ppid !== parent || seen.has(candidate)) continue;
      seen.add(candidate);
      queue.push(candidate);
      if (row.pgid !== pid) found.push({ pid: candidate, lstart: row.lstart });
    }
  }
  return found;
}

/**
 * Ends a command we started and is still unreaped: its whole process group first, then
 * descendants that left the group (detached ones), each only after a fresh check that the pid
 * still has the start time it had when listed. Never throws.
 */
export function killCommandTree(pid: number, ps: SyncPs = psSync): void {
  let detached: { pid: number; lstart: string }[] = [];
  try {
    detached = descendantsOutsideGroup(pid, ps);
  } catch {
    detached = [];
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  for (const descendant of detached) {
    try {
      const current = ps(["-o", "lstart=", "-p", String(descendant.pid)]);
      if (current === null || current.trim() !== descendant.lstart.trim()) continue;
      process.kill(descendant.pid, "SIGKILL");
    } catch {
      // Gone, or not ours.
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
