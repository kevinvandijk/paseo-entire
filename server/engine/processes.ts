import path from "node:path";
import type { CommandRunner } from "./command";

/**
 * Process observation through `ps` (macOS and Linux). `entire review` starts its reviewers as
 * direct children (`claude -p … --model <m>`, `codex exec … --model <m>`, Codex through a node
 * wrapper with a native child), then, after every reviewer finished, the judge
 * (`claude --print … --setting-sources '' --strict-mcp-config`). Command lines from `ps` lose their
 * quoting, so arguments are matched as whitespace-separated words.
 */

export interface ProcessInfo {
  pid: number;
  ppid: number;
  /**
   * Start time in epoch milliseconds (whole seconds, from `ps` lstart). Together with the pid it
   * identifies a process: a reused pid has a different start time.
   */
  startedAtMs: number;
  args: string;
}

/** A process identity: pid plus start time. */
export interface ProcessIdentity {
  pid: number;
  startedAtMs: number;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Parses `ps` lstart (`Thu Nov 12 18:37:00 2026`). `ps` runs with `TZ=UTC` and `LC_ALL=C`, so the
 * value is UTC whatever the daemon's or the system's time zone is.
 */
export function parseStartTime(value: string): number | null {
  const match = /^\w{3}\s+(\w{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(\d{4})$/.exec(value.trim());
  if (!match) return null;
  const month = MONTHS.indexOf(match[1] as string);
  if (month === -1) return null;
  const [, , day, hours, minutes, seconds, year] = match.map(Number) as number[];
  return Date.UTC(year as number, month, day, hours, minutes, seconds);
}

/** The environment every `ps` call runs with: fixed locale and UTC times. */
export const PS_ENV = { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" };

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{1,2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

/** Parses `ps -A -ww -o pid=,ppid=,lstart=,args=` output. Unreadable lines are skipped. */
export function parseProcessList(output: string): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of output.split("\n")) {
    const match = PS_LINE.exec(line);
    if (!match) continue;
    const [, pid, ppid, started, args] = match;
    const startedAtMs = parseStartTime(started as string);
    if (startedAtMs === null) continue;
    processes.push({ pid: Number(pid), ppid: Number(ppid), startedAtMs, args: (args as string).trim() });
  }
  return processes;
}

export async function listProcesses(run: CommandRunner): Promise<ProcessInfo[]> {
  const result = await run(["ps", "-A", "-ww", "-o", "pid=,ppid=,lstart=,args="], {
    cwd: "/",
    env: PS_ENV,
    timeoutMs: 10_000,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(`ps failed: ${result.startError ?? (result.stderr.trim() || result.exitCode)}`);
  }
  // A cut-off listing would make missing processes look gone.
  if (result.truncated || result.outputIncomplete) throw new Error("ps printed an incomplete process listing.");
  return parseProcessList(result.stdout);
}

/**
 * The start time of one process right now: null when no process has that pid, an error when `ps`
 * could not tell. Used right before signalling a pid that is not the engine's own child.
 */
export type ProcessStartReader = (pid: number) => Promise<number | null>;

export function createProcessStartReader(run: CommandRunner): ProcessStartReader {
  return async (pid) => {
    const result = await run(["ps", "-o", "lstart=", "-p", String(pid)], { cwd: "/", env: PS_ENV, timeoutMs: 5_000 });
    if (result.startError || result.timedOut) throw new Error(`ps failed: ${result.startError ?? "timed out"}`);
    const started = parseStartTime(result.stdout);
    if (started !== null) return started;
    // ps exits 1 with no output when the process does not exist.
    if (result.exitCode === 1 && result.stdout.trim() === "") return null;
    throw new Error(`ps could not report process ${pid}: ${result.stderr.trim() || `exit code ${result.exitCode}`}`);
  };
}

export class ProcessTree {
  private readonly byPid = new Map<number, ProcessInfo>();
  private readonly childrenByPid = new Map<number, ProcessInfo[]>();

  constructor(readonly processes: readonly ProcessInfo[]) {
    for (const info of processes) this.byPid.set(info.pid, info);
    for (const info of processes) {
      if (info.ppid === info.pid) continue;
      const siblings = this.childrenByPid.get(info.ppid) ?? [];
      siblings.push(info);
      this.childrenByPid.set(info.ppid, siblings);
    }
  }

  get(pid: number): ProcessInfo | undefined {
    return this.byPid.get(pid);
  }

  has(pid: number): boolean {
    return this.byPid.has(pid);
  }

  /** Whether this exact process (same pid and start time) is still running. */
  isRunning(identity: ProcessIdentity): boolean {
    return this.byPid.get(identity.pid)?.startedAtMs === identity.startedAtMs;
  }

  children(pid: number): ProcessInfo[] {
    return [...(this.childrenByPid.get(pid) ?? [])].sort((a, b) => a.pid - b.pid);
  }

  /** Every descendant, breadth first. */
  descendants(pid: number): ProcessInfo[] {
    const found: ProcessInfo[] = [];
    const seen = new Set<number>([pid]);
    const queue = [pid];
    while (queue.length > 0) {
      const current = queue.shift() as number;
      for (const child of this.children(current)) {
        if (seen.has(child.pid)) continue;
        seen.add(child.pid);
        found.push(child);
        queue.push(child.pid);
      }
    }
    return found;
  }

  /** The nearest ancestor (or the process itself) that matches. */
  findAncestor(pid: number, matches: (info: ProcessInfo) => boolean): ProcessInfo | undefined {
    const seen = new Set<number>();
    let current = this.byPid.get(pid);
    while (current && !seen.has(current.pid)) {
      if (matches(current)) return current;
      seen.add(current.pid);
      current = this.byPid.get(current.ppid);
    }
    return undefined;
  }
}

export function commandWords(args: string): string[] {
  return args.split(/\s+/).filter((word) => word !== "");
}

const INTERPRETERS = new Set(["node", "nodejs", "bun", "deno"]);

/** The program a command line runs, looking through a script interpreter. */
export function programOf(words: readonly string[]): { program: string; rest: string[]; script?: string } {
  const [first = "", ...rest] = words;
  const base = path.basename(first);
  if ((INTERPRETERS.has(base) || /^node\d+$/.test(base)) && rest.length > 0) {
    const index = rest.findIndex((word) => !word.startsWith("-"));
    if (index !== -1) {
      const script = rest[index] as string;
      return { program: path.basename(script), rest: rest.slice(index + 1), script };
    }
  }
  return { program: base, rest };
}

/** `entire review` invocations that only print something and exit. */
const NON_RUN_FLAGS = new Set([
  "--list",
  "--findings",
  "--show-config",
  "--configure",
  "--agents",
  "--models",
  "--edit",
  "--help",
  "-h",
]);

/** `entire review` options followed by a value, which is data, not an option. */
const VALUE_FLAGS = new Set([
  "--profile",
  "--timeout",
  "--base",
  "--target",
  "--agent",
  "--model",
  "--trust-target",
  "--context",
  "--set-agents",
  "--set-judge",
  "--set-output",
  "--set-task",
  "--set-model",
  "--set-slot",
  "--set-config",
]);

/**
 * An `entire review` process that runs a review (not `--list`, `--findings` and the like).
 * `ps` loses quoting, so option values are skipped, and everything after `--prompt` is treated
 * as the prompt: its words can look like options (`--prompt Review --help handling`).
 */
export function isEntireReviewRun(args: string): boolean {
  const { program, rest } = programOf(commandWords(args));
  if (program !== "entire" || rest[0] !== "review") return false;
  for (let index = 1; index < rest.length; index += 1) {
    const word = rest[index] as string;
    if (word === "--prompt" || word.startsWith("--prompt=")) return true;
    if (VALUE_FLAGS.has(word)) {
      index += 1;
      continue;
    }
    if (NON_RUN_FLAGS.has(word)) return false;
    const [flag, value] = word.split("=", 2) as [string, string | undefined];
    // `--list=false` keeps the flag off; any other value turns it on.
    if (value !== undefined && NON_RUN_FLAGS.has(flag) && !/^(false|0)$/i.test(value)) return false;
  }
  return true;
}

export type AgentRole = { role: "reviewer" | "judge"; agent: string; model?: string };

const AGENT_PROGRAMS = new Map([
  ["claude", "claude-code"],
  ["codex", "codex"],
  ["gemini", "gemini"],
  ["opencode", "opencode"],
  ["cursor-agent", "cursor"],
  ["copilot", "copilot"],
  ["qwen", "qwen"],
  ["droid", "droid"],
  ["amp", "amp"],
  ["pi", "pi"],
]);

function agentOf(words: readonly string[]): string | undefined {
  const { program, script } = programOf(words);
  if (script?.includes("/@anthropic-ai/claude-code/")) return "claude-code";
  if (script?.includes("/@openai/codex/")) return "codex";
  if (AGENT_PROGRAMS.has(program)) return AGENT_PROGRAMS.get(program);
  if (program.startsWith("entire-agent-")) return program.slice("entire-agent-".length);
  return undefined;
}

/** The last `--model` value: earlier occurrences can sit inside prompt text on the command line. */
function modelOf(words: readonly string[]): string | undefined {
  let model: string | undefined;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string;
    if ((word === "--model" || word === "-m") && index + 1 < words.length) model = words[index + 1];
    else if (word.startsWith("--model=")) model = word.slice("--model=".length);
  }
  return model;
}

/** What a direct child of `entire review` is: a reviewer, the judge, or something else. */
export function classifyReviewChild(args: string): AgentRole | null {
  const words = commandWords(args);
  const agent = agentOf(words);
  if (!agent) return null;
  // The judge runs without the user's configuration: Claude with `--strict-mcp-config` and
  // `--setting-sources`, Codex with `--ignore-user-config`.
  const judge =
    words.includes("--strict-mcp-config") ||
    words.some((word) => word.startsWith("--setting-sources")) ||
    words.includes("--ignore-user-config");
  return { role: judge ? "judge" : "reviewer", agent, model: modelOf(words) };
}

export interface ObservedAgentProcess {
  pid: number;
  startedAtMs: number;
  agent: string;
  model?: string;
  /** The process and everything below it (Codex runs a native child under a node launcher). */
  descendantPids: number[];
}

export interface ReviewTreeObservation {
  /** The `entire review` process, when found at or below the root. */
  entire?: ProcessInfo;
  reviewers: ObservedAgentProcess[];
  judge?: ObservedAgentProcess;
  /** Every process in the tree, root included, for stopping it. */
  pids: number[];
  /** The same processes with their start times. */
  identities: ProcessIdentity[];
}

/**
 * Finds `entire review` at or below `rootPid` and classifies its children. `rootIsEntire` skips
 * recognizing the root from its command line when the caller launched `entire review` itself.
 */
export function inspectReviewTree(
  tree: ProcessTree,
  rootPid: number,
  options: { rootIsEntire?: boolean } = {},
): ReviewTreeObservation {
  const root = tree.get(rootPid);
  if (!root) return { reviewers: [], pids: [], identities: [] };
  const below = tree.descendants(rootPid);
  const all = [root, ...below];
  const pids = all.map((info) => info.pid);
  const identities = all.map((info) => ({ pid: info.pid, startedAtMs: info.startedAtMs }));
  const entire = options.rootIsEntire ? root : all.find((info) => isEntireReviewRun(info.args));
  if (!entire) return { reviewers: [], pids, identities };

  const reviewers: ObservedAgentProcess[] = [];
  let judge: ObservedAgentProcess | undefined;
  for (const child of tree.children(entire.pid)) {
    const role = classifyReviewChild(child.args);
    if (!role) continue;
    const observed = {
      pid: child.pid,
      startedAtMs: child.startedAtMs,
      agent: role.agent,
      model: role.model,
      descendantPids: [child.pid, ...tree.descendants(child.pid).map((info) => info.pid)],
    };
    if (role.role === "judge") judge = observed;
    else reviewers.push(observed);
  }
  return { entire, reviewers, judge, pids, identities };
}
