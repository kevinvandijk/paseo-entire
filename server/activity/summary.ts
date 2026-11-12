import path from "node:path";
import { asArray, asRecord, asString, parseJsonObject, type JsonRecord } from "./json";

/**
 * One-line activity summaries. They name what a reviewer does (a tool and a short target) and
 * never carry file contents, tool output or prompt text.
 */

export const SUMMARY_MAX_LENGTH = 80;

export const SUMMARY_STARTING = "Starting";
export const SUMMARY_THINKING = "Thinking";
export const SUMMARY_WRITING = "Writing review";
export const SUMMARY_DONE = "Done";
export const SUMMARY_STOPPED = "Stopped";

/** The first line of `text`, whitespace collapsed, cut to `max` characters with an ellipsis. */
export function oneLine(text: string, max = SUMMARY_MAX_LENGTH): string {
  const first = text.split(/\r?\n/, 1)[0] ?? "";
  const collapsed = first.replace(/\s+/g, " ").trim();
  const chars = Array.from(collapsed);
  if (chars.length <= max) return collapsed;
  return `${chars.slice(0, Math.max(1, max - 1)).join("").trimEnd()}…`;
}

/** A path relative to the checkout when it is inside it, else its last two segments. */
export function shortPath(filePath: string, checkout: string): string {
  if (!path.isAbsolute(filePath)) return filePath;
  const relative = path.relative(checkout, filePath);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) return relative;
  if (!relative) return ".";
  const segments = filePath.split(path.sep).filter(Boolean);
  return segments.length <= 2 ? filePath : `…/${segments.slice(-2).join("/")}`;
}

function withTarget(label: string, target: string | undefined, separator = " "): string {
  return oneLine(target ? `${label}${separator}${target}` : label);
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

/** A Claude Code `tool_use` block: tool name plus a short target. */
export function summarizeClaudeTool(name: string, input: unknown, checkout: string): string {
  const args = asRecord(input) ?? {};
  const file = asString(args.file_path) ?? asString(args.notebook_path);
  switch (name) {
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "NotebookRead":
      return withTarget(name, file && shortPath(file, checkout));
    case "Bash":
      return summarizeShell(args.command, "Bash");
    case "Grep": {
      // The pattern is free text; only where it searches is shown.
      const where = asString(args.path);
      return withTarget("Grep", where && `in ${shortPath(where, checkout)}`);
    }
    case "Glob":
      return withTarget("Glob", asString(args.pattern));
    case "LS":
      return withTarget("LS", asString(args.path) && shortPath(asString(args.path)!, checkout));
    case "WebFetch":
      return withTarget("WebFetch", hostOf(asString(args.url)));
    case "WebSearch":
      return "WebSearch";
    case "Task":
    case "Agent":
      return "Agent";
    case "TodoWrite":
      return "Updating todos";
    case "Skill":
      return withTarget("Skill", asString(args.skill) ?? asString(args.name));
    default: {
      const mcp = /^mcp__(.+?)__(.+)$/.exec(name);
      if (mcp) return oneLine(`${mcp[1]}: ${mcp[2]}`);
      return oneLine(name || "Tool call");
    }
  }
}

/** The script of a `["bash", "-lc", script]` style argv, or the argv joined. */
function commandText(command: unknown): string | undefined {
  const text = asString(command);
  if (text) return text;
  const argv = asArray(command)?.filter((part): part is string => typeof part === "string");
  if (!argv || argv.length === 0) return undefined;
  const shellFlag = argv.findIndex((part) => part === "-lc" || part === "-c");
  if (shellFlag !== -1 && argv[shellFlag + 1]) return argv[shellFlag + 1];
  return argv.join(" ");
}

export const SUMMARY_SHELL_FALLBACK = "Running a shell command";

/** Programs that only prefix another command. Value: options that take an argument. */
const WRAPPERS: Record<string, readonly string[]> = {
  env: ["-u", "-C", "-S"],
  sudo: ["-u", "-g", "-C", "-h", "-p", "-U", "-r", "-t"],
  command: [],
  exec: ["-a"],
  nohup: [],
  time: ["-f", "-o"],
  nice: ["-n"],
  timeout: ["-s", "-k"],
  stdbuf: ["-i", "-o", "-e"],
};

/** Commands that set up rather than do the work, such as `cd dir && npm test`. */
const SETUP_PROGRAMS = new Set(["cd", "pushd", "popd", "export", "set", "unset", "source", ".", "true", ":"]);

const PACKAGE_MANAGER_SUBCOMMANDS = new Set(["test", "run", "install", "ci", "build", "lint", "typecheck", "check", "format"]);

/**
 * Developer commands shown with their subcommand. A subcommand is a fixed word (or, for `run` and
 * `make`, a script or target name); no other argument is ever shown.
 */
const SUBCOMMANDS: Record<string, ReadonlySet<string> | "name"> = {
  git: new Set([
    "status", "diff", "log", "show", "blame", "grep", "branch", "rev-parse", "ls-files", "ls-tree",
    "merge-base", "fetch", "checkout", "switch", "stash", "add", "commit", "restore", "reset",
    "worktree", "remote", "tag", "describe", "shortlog", "cat-file",
  ]),
  npm: PACKAGE_MANAGER_SUBCOMMANDS,
  pnpm: PACKAGE_MANAGER_SUBCOMMANDS,
  yarn: PACKAGE_MANAGER_SUBCOMMANDS,
  bun: PACKAGE_MANAGER_SUBCOMMANDS,
  cargo: new Set(["test", "build", "check", "clippy", "run", "fmt", "bench", "doc"]),
  go: new Set(["test", "build", "vet", "run", "mod", "generate"]),
  make: "name",
};

/** Git options before the subcommand that take a separate argument. */
const GIT_OPTIONS_WITH_ARGUMENT = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const PROGRAM_PATH = /^[A-Za-z0-9_./+-]+$/;
const PROGRAM_NAME = /^[A-Za-z0-9_.+-]{1,40}$/;
const SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,39}$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The program and, for known developer tools, the subcommand of one simple command. */
function describeSimpleCommand(segment: string): { program: string; label: string } | undefined {
  // Redirections and subshells end the words this looks at.
  const words = (segment.split(/[<>()`]/, 1)[0] ?? "").trim().split(/\s+/).filter(Boolean);
  let index = 0;
  const skipOptions = (withArgument: readonly string[]) => {
    while (index < words.length && (words[index]!.startsWith("-") || ASSIGNMENT.test(words[index]!))) {
      index += withArgument.includes(words[index]!) ? 2 : 1;
    }
  };
  for (;;) {
    while (index < words.length && ASSIGNMENT.test(words[index]!)) index += 1;
    const word = words[index];
    if (!word || !PROGRAM_PATH.test(word)) return undefined;
    const program = word.slice(word.lastIndexOf("/") + 1);
    if (!PROGRAM_NAME.test(program)) return undefined;
    index += 1;
    const wrapper = WRAPPERS[program];
    if (!wrapper) {
      return { program, label: withSubcommand(program, words.slice(index)) };
    }
    skipOptions(wrapper);
    if (program === "timeout" && /^\d/.test(words[index] ?? "")) index += 1;
  }
}

function withSubcommand(program: string, rest: string[]): string {
  const allowed = SUBCOMMANDS[program];
  if (!allowed) return program;
  let index = 0;
  if (program === "git") {
    while (index < rest.length && rest[index]!.startsWith("-")) {
      index += GIT_OPTIONS_WITH_ARGUMENT.has(rest[index]!) ? 2 : 1;
    }
  }
  const subcommand = rest[index];
  if (!subcommand) return program;
  if (allowed === "name") return SCRIPT_NAME.test(subcommand) ? `${program} ${subcommand}` : program;
  if (!allowed.has(subcommand)) return program;
  const script = rest[index + 1];
  if (subcommand === "run" && program !== "cargo" && program !== "go" && script && SCRIPT_NAME.test(script)) {
    return `${program} run ${script}`;
  }
  return `${program} ${subcommand}`;
}

/**
 * A shell command as `<label>: <program>` (plus a known subcommand), never with its arguments:
 * they can hold file contents or prompt text. Falls back to "Running a shell command".
 */
export function summarizeShell(command: unknown, label = "Shell"): string {
  const text = commandText(command);
  if (!text) return SUMMARY_SHELL_FALLBACK;
  for (const segment of text.split(/\n|;|&&|\|\||\||&/)) {
    if (!segment.trim()) continue;
    const described = describeSimpleCommand(segment);
    if (!described) return SUMMARY_SHELL_FALLBACK;
    if (!SETUP_PROGRAMS.has(described.program)) return oneLine(`${label}: ${described.label}`);
    // Past a heredoc or an open quote, the next "segment" is text, not a command.
    const openQuote = (segment.split('"').length - 1) % 2 === 1 || (segment.split("'").length - 1) % 2 === 1;
    if (openQuote || segment.includes("<<")) return SUMMARY_SHELL_FALLBACK;
  }
  return SUMMARY_SHELL_FALLBACK;
}

/** Codex's own reading of a shell command (`parsed_cmd`): read, search, list or unknown. */
function summarizeParsedCommand(parsed: JsonRecord, checkout: string): string | undefined {
  const target = (value: unknown) => {
    const text = asString(value);
    return text && shortPath(text, checkout);
  };
  switch (asString(parsed.type)) {
    case "read":
      return withTarget("Read", target(parsed.path) ?? target(parsed.name));
    case "search": {
      // The query is free text; only where it searches is shown.
      const where = target(parsed.path);
      return withTarget("Search", where && `in ${where}`);
    }
    case "list_files":
      return withTarget("List", target(parsed.path) ?? ".");
    default:
      return undefined;
  }
}

/** A Codex command execution (`CommandExecution` item or `exec_command_begin` event). */
export function summarizeCodexCommand(item: JsonRecord, checkout: string): string {
  const parsed = (asArray(item.parsed_cmd) ?? []).map(asRecord).filter((entry) => entry !== undefined);
  const first = parsed[0];
  const known = first && summarizeParsedCommand(first, checkout);
  if (known) {
    return parsed.length > 1 ? oneLine(`${oneLine(known, SUMMARY_MAX_LENGTH - 6)} (+${parsed.length - 1})`) : known;
  }
  return summarizeShell(item.command ?? first?.cmd);
}

/** A Codex `response_item` tool call (`function_call`, `custom_tool_call`, `local_shell_call`, ...). */
export function summarizeCodexCall(payload: JsonRecord): string {
  const type = asString(payload.type) ?? "";
  const name = asString(payload.name);
  if (type === "local_shell_call") return summarizeShell(asRecord(payload.action)?.command);
  if (type === "web_search_call") return "Web search";
  if (name === "apply_patch") return "Editing files";
  if (name === "update_plan") return "Updating plan";
  if (name === "view_image") return "Viewing image";
  if (name === "wait" || name === "write_stdin") return "Waiting for a command";
  if (type === "function_call") {
    const args = parseJsonObject(payload.arguments);
    if (name === "shell" || name === "local_shell" || name === "container.exec") {
      return summarizeShell(args?.command);
    }
    if (name === "exec_command") return summarizeShell(args?.cmd ?? args?.command);
  }
  // Code-mode `exec` carries a script; its commands show up as completed items.
  if (type === "custom_tool_call" && name === "exec") return "Running commands";
  return withTarget("Tool", name, ": ");
}
