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
  /**
   * True when an output stream was still open when the result had to settle (a descendant kept
   * it open), so the output may be incomplete.
   */
  outputIncomplete?: boolean;
  /**
   * Descendants outside the command's process group that cleanup could not confirm it ended
   * (its time budget ran out, or they could not be checked).
   */
  unconfirmedDescendants?: number[];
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
    if (options.signal?.aborted) {
      // Cancelled before it started: never run the program.
      resolve({ exitCode: null, signal: null, stdout: "", stderr: "", timedOut: false, aborted: true, truncated: false });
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
    const ended = { stdout: child.stdout === null, stderr: child.stderr === null };
    child.stdout?.on("end", () => {
      ended.stdout = true;
    });
    child.stderr?.on("end", () => {
      ended.stderr = true;
    });

    let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    let unconfirmedDescendants: number[] | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;
    const settleWithin = (ms: number) => {
      if (settleTimer || settled) return;
      settleTimer = setTimeout(() => {
        const outputIncomplete = !ended.stdout || !ended.stderr;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          exitCode: timedOut || aborted ? null : (exitInfo?.code ?? null),
          signal: exitInfo?.signal ?? null,
          ...(outputIncomplete ? { outputIncomplete } : {}),
        });
      }, ms);
    };
    const kill = () => {
      // The settlement timer starts first, so the bounded cleanup counts against the same budget.
      settleWithin(SETTLE_AFTER_KILL_MS);
      // Only while the child is unreaped are its pid and group ours. Reaping happens on the event
      // loop, so it cannot happen during the synchronous cleanup.
      if (!exitInfo && child.pid !== undefined) {
        const { unconfirmed, listed } = killCommandTree(child.pid);
        if (unconfirmed.length > 0) {
          unconfirmedDescendants = unconfirmed;
          console.error(`Could not confirm that these processes ended: ${unconfirmed.join(", ")}`);
        }
        if (!listed) console.error(`Could not list the descendants of ${argv[0]}; detached ones may still run.`);
      }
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
        ...(unconfirmedDescendants ? { unconfirmedDescendants } : {}),
        ...result,
      });
    };

    child.on("error", (error) => finish({ startError: error.message }));
    child.on("exit", (code, signal) => {
      exitInfo = { code, signal };
      // The command ended: only draining its output remains, so a later timeout or abort must not
      // turn its exit code into a timeout.
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", abort);
      settleWithin(SETTLE_AFTER_EXIT_MS);
    });
    child.on("close", (code, signal) =>
      finish({ exitCode: timedOut || aborted ? null : code, signal: signal ?? null }),
    );
  });

const PS_ENV = { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" };

/**
 * A synchronous `ps` call; null when it fails. `allowMissing` accepts the output of `ps -p` that
 * exits 1 because some of the selected pids do not exist.
 */
export type SyncPs = (args: string[], timeoutMs: number, allowMissing?: boolean) => string | null;

const psSync: SyncPs = (args, timeoutMs, allowMissing = false) => {
  try {
    return execFileSync("ps", args, {
      env: PS_ENV,
      timeout: Math.max(1, Math.round(timeoutMs)),
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch (error) {
    return psOutputFromFailure(error, allowMissing);
  }
};

/**
 * What a failed synchronous `ps` call still tells: only a completed `ps -p` that exited 1 because
 * some selected pids are gone has meaningful output. A timeout, a signal or a full buffer leaves
 * partial output, which would make missing pids look gone, so it is null.
 */
export function psOutputFromFailure(error: unknown, allowMissing: boolean): string | null {
  const failure = error as { stdout?: unknown; status?: number | null; signal?: string | null; code?: string };
  const completedWithMissing =
    allowMissing && failure.status === 1 && !failure.signal && failure.code !== "ETIMEDOUT" && failure.code !== "ENOBUFS";
  return completedWithMissing && typeof failure.stdout === "string" ? failure.stdout : null;
}

/** Total time the synchronous cleanup may take. */
export const CLEANUP_BUDGET_MS = 1_000;

/** Descendants of `pid` outside its process group, with their lstart text, from one listing. */
function descendantsOutsideGroup(output: string, pid: number): { pid: number; lstart: string }[] {
  const childrenOf = new Map<number, { pid: number; pgid: number; lstart: string }[]>();
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const parent = Number(match[2]);
    const siblings = childrenOf.get(parent) ?? [];
    siblings.push({ pid: Number(match[1]), pgid: Number(match[3]), lstart: match[4] as string });
    childrenOf.set(parent, siblings);
  }
  const found: { pid: number; lstart: string }[] = [];
  const queue = [pid];
  const seen = new Set(queue);
  for (let index = 0; index < queue.length; index += 1) {
    for (const child of childrenOf.get(queue[index] as number) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      queue.push(child.pid);
      if (child.pgid !== pid) found.push({ pid: child.pid, lstart: child.lstart });
    }
  }
  return found;
}

/**
 * Ends a command we started and is still unreaped, within one time budget and with at most two
 * `ps` calls: one listing (before the group dies, so detached descendants can still be found
 * through their parents), the process group kill, then one batched check of the detached
 * descendants' start times right before signalling each. Descendants the budget or a failed `ps`
 * leaves unchecked are returned, not signalled. Never throws.
 */
export function killCommandTree(
  pid: number,
  options: { ps?: SyncPs; budgetMs?: number; now?: () => number } = {},
): { unconfirmed: number[]; listed: boolean } {
  const ps = options.ps ?? psSync;
  const now = options.now ?? Date.now;
  const deadline = now() + (options.budgetMs ?? CLEANUP_BUDGET_MS);
  const remaining = () => deadline - now();

  let detached: { pid: number; lstart: string }[] = [];
  let listed = false;
  try {
    const output = remaining() > 0 ? ps(["-A", "-o", "pid=,ppid=,pgid=,lstart="], remaining()) : null;
    if (output !== null) {
      detached = descendantsOutsideGroup(output, pid);
      listed = true;
    }
  } catch {
    listed = false;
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
  if (!listed) return { unconfirmed: [], listed: false };
  if (detached.length === 0) return { unconfirmed: [], listed: true };

  let current: Map<number, string> | null = null;
  try {
    const output =
      remaining() > 0
        ? ps(["-o", "pid=,lstart=", "-p", detached.map((entry) => entry.pid).join(",")], remaining(), true)
        : null;
    if (output !== null) {
      current = new Map();
      for (const line of output.split("\n")) {
        const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
        if (match) current.set(Number(match[1]), match[2] as string);
      }
    }
  } catch {
    current = null;
  }
  if (current === null) return { unconfirmed: detached.map((entry) => entry.pid), listed: true };
  for (const descendant of detached) {
    // Signalled only when the pid still has the start time it had in the listing.
    if (current.get(descendant.pid) !== descendant.lstart.trim()) continue;
    try {
      process.kill(descendant.pid, "SIGKILL");
    } catch {
      // Gone, or not ours.
    }
  }
  return { unconfirmed: [], listed: true };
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
