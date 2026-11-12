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
  /** Start time in epoch milliseconds, accurate to about a second. */
  startedAtMs: number;
  args: string;
}

/** Parses `ps` elapsed time: `[[dd-]hh:]mm:ss`. */
export function parseElapsedSeconds(value: string): number | null {
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  return (
    Number(days ?? 0) * 86_400 + Number(hours ?? 0) * 3_600 + Number(minutes) * 60 + Number(seconds)
  );
}

/** Parses `ps -A -ww -o pid=,ppid=,etime=,args=` output. Unreadable lines are skipped. */
export function parseProcessList(output: string, nowMs: number): ProcessInfo[] {
  const processes: ProcessInfo[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, pid, ppid, elapsed, args] = match;
    const seconds = parseElapsedSeconds(elapsed as string);
    if (seconds === null) continue;
    processes.push({
      pid: Number(pid),
      ppid: Number(ppid),
      startedAtMs: nowMs - seconds * 1000,
      args: (args as string).trim(),
    });
  }
  return processes;
}

export async function listProcesses(run: CommandRunner, nowMs: number): Promise<ProcessInfo[]> {
  const result = await run(["ps", "-A", "-ww", "-o", "pid=,ppid=,etime=,args="], {
    cwd: "/",
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
    timeoutMs: 10_000,
    maxOutputBytes: 16 * 1024 * 1024,
  });
  if (result.exitCode !== 0) {
    throw new Error(`ps failed: ${result.startError ?? (result.stderr.trim() || result.exitCode)}`);
  }
  return parseProcessList(result.stdout, nowMs);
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

/** An `entire review` process that runs a review (not `--list`, `--findings` and the like). */
export function isEntireReviewRun(args: string): boolean {
  const { program, rest } = programOf(commandWords(args));
  if (program !== "entire") return false;
  if (rest[0] !== "review") return false;
  return !rest.some((word) => NON_RUN_FLAGS.has(word));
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

function modelOf(words: readonly string[]): string | undefined {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index] as string;
    if (word === "--model" || word === "-m") return words[index + 1];
    if (word.startsWith("--model=")) return word.slice("--model=".length);
  }
  return undefined;
}

/** What a direct child of `entire review` is: a reviewer, the judge, or something else. */
export function classifyReviewChild(args: string): AgentRole | null {
  const words = commandWords(args);
  const agent = agentOf(words);
  if (!agent) return null;
  // The judge runs without the checkout's settings and MCP servers; reviewers keep them.
  const judge =
    words.includes("--strict-mcp-config") || words.some((word) => word.startsWith("--setting-sources"));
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
}

/** Finds `entire review` at or below `rootPid` and classifies its children. */
export function inspectReviewTree(tree: ProcessTree, rootPid: number): ReviewTreeObservation {
  const root = tree.get(rootPid);
  if (!root) return { reviewers: [], pids: [] };
  const below = tree.descendants(rootPid);
  const pids = [rootPid, ...below.map((info) => info.pid)];
  const entire = [root, ...below].find((info) => isEntireReviewRun(info.args));
  if (!entire) return { reviewers: [], pids };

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
  return { entire, reviewers, judge, pids };
}
