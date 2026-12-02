import { stat } from "node:fs/promises";
import path from "node:path";
import { type GateState, STATUS_TIMEOUT_MS } from "../../shared/run-state";
import { type CommandRunner, commandFailureReason } from "./command";

/**
 * Gate support: the repository's optional status command (prints JSON) and its optional
 * "round running" marker file, relative to the checkout's own git directory.
 */

export { STATUS_TIMEOUT_MS };
const STATUS_MAX_BYTES = 512 * 1024;
const OUTPUT_PREVIEW_CHARS = 4 * 1024;
export const STATUS_CACHE_MS = 60_000;

export interface StatusResult {
  gate: GateState;
  /** True when the run was stopped through the abort signal; such results are not cached. */
  aborted: boolean;
}

function preview(text: string): string | undefined {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  return trimmed.length > OUTPUT_PREVIEW_CHARS ? `${trimmed.slice(0, OUTPUT_PREVIEW_CHARS)}…` : trimmed;
}

export async function runStatusCommand(
  run: CommandRunner,
  argv: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; now: () => Date; signal?: AbortSignal; timeoutMs?: number },
): Promise<StatusResult> {
  const result = await run(argv, {
    cwd: options.cwd,
    env: options.env,
    timeoutMs: options.timeoutMs ?? STATUS_TIMEOUT_MS,
    maxOutputBytes: STATUS_MAX_BYTES,
    signal: options.signal,
  });
  const checkedAt = options.now().toISOString();
  // A cancelled run is reported as cancelled whatever else happened to it, so it is never cached.
  if (result.aborted) {
    return { aborted: true, gate: { state: "failed", checkedAt, exitCode: null, output: commandFailureReason(result) } };
  }
  if (result.timedOut) {
    return {
      aborted: false,
      gate: { state: "timeout", checkedAt, exitCode: null, output: preview(result.stdout + result.stderr) },
    };
  }
  if (result.outputIncomplete) {
    // A descendant kept the output open: what was read may be cut off, even if it parses.
    return {
      aborted: false,
      gate: { state: "failed", checkedAt, exitCode: result.exitCode, output: "The status command's output did not finish." },
    };
  }
  if (result.startError) {
    return { aborted: false, gate: { state: "failed", checkedAt, exitCode: null, output: commandFailureReason(result) } };
  }
  if (!result.truncated) {
    try {
      // A gate may exit non-zero to report a failing status; its JSON is still the status.
      return { aborted: false, gate: { state: "ok", checkedAt, json: JSON.parse(result.stdout), exitCode: result.exitCode } };
    } catch {
      // Not JSON; reported below.
    }
  }
  return {
    aborted: false,
    gate: {
      state: result.exitCode === 0 ? "not-json" : "failed",
      checkedAt,
      exitCode: result.exitCode,
      output: result.truncated ? "The status command printed more than 512 KB." : preview(result.stdout + "\n" + result.stderr),
    },
  };
}

/**
 * Caches status command results per checkout and command for a minute. Only work that cannot be
 * cancelled is shared: a run's own (abortable) status command runs outside the cache and is
 * stored here once it completed.
 */
export class GateStatusCache {
  private readonly entries = new Map<string, { atMs: number; result: Promise<StatusResult> }>();

  constructor(
    private readonly run: CommandRunner,
    private readonly now: () => Date,
  ) {}

  /**
   * The effective PATH is part of the key: a repository's extra PATH entries change which programs
   * the command finds, so a result from before a settings change is never reused.
   */
  private key(cacheKey: string, argv: readonly string[], env: NodeJS.ProcessEnv): string {
    return `${cacheKey}\0${argv.join("\0")}\0${env.PATH ?? ""}`;
  }

  get(
    cacheKey: string,
    argv: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv; refresh?: boolean },
  ): Promise<StatusResult> {
    const key = this.key(cacheKey, argv, options.env);
    const cached = this.entries.get(key);
    const nowMs = this.now().getTime();
    if (cached && !options.refresh && nowMs - cached.atMs < STATUS_CACHE_MS) return cached.result;
    const result = runStatusCommand(this.run, argv, { cwd: options.cwd, env: options.env, now: this.now });
    this.entries.set(key, { atMs: nowMs, result });
    return result;
  }

  /** Shares a completed result that was produced outside the cache. */
  store(cacheKey: string, argv: readonly string[], options: { env: NodeJS.ProcessEnv }, result: StatusResult): void {
    if (result.aborted) return;
    this.entries.set(this.key(cacheKey, argv, options.env), { atMs: this.now().getTime(), result: Promise.resolve(result) });
  }
}

export function markerPath(gitDir: string, markerFile: string): string {
  return path.join(gitDir, markerFile);
}

export async function markerExists(gitDir: string, markerFile: string): Promise<boolean> {
  try {
    await stat(markerPath(gitDir, markerFile));
    return true;
  } catch {
    return false;
  }
}
