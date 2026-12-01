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
      // A pattern is free text too.
      return "Glob";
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

export const SUMMARY_SHELL_FALLBACK = "Running a shell command";

/**
 * Shell summaries use an allowlist: they name a program only when it is one of these well-known
 * developer tools, and a subcommand only from the fixed lists below. Every other token of a
 * command (arguments, options, scripts, unknown programs) can hold file contents or prompt text
 * and is never shown; when in doubt the summary is "Running a shell command".
 */
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);

const PROGRAMS = new Set([
  ...SHELLS,
  "git", "gh", "npm", "pnpm", "yarn", "bun", "bunx", "npx", "node", "deno", "tsc", "vitest", "jest",
  "eslint", "prettier", "biome", "make", "cargo", "rustc", "go", "python", "python3", "pip", "pip3",
  "pytest", "uv", "ruff", "mypy", "rg", "grep", "find", "fd", "ls", "cat", "head", "tail", "sed",
  "awk", "jq", "wc", "sort", "uniq", "diff", "tree", "pwd", "echo", "printf", "docker", "curl",
  "entire", "codex", "claude",
]);

/** Prefixes skipped before the program, but only when no option follows them. */
const WRAPPERS = new Set(["env", "time", "nohup", "command", "sudo", "nice"]);
const DURATION = /^\d+(\.\d+)?[smhd]?$/;

/** Commands that set up rather than do the work, such as `cd dir && npm test`. */
const SETUP_PROGRAMS = new Set(["cd", "pushd", "popd", "export", "set", "unset", "source", "."]);

const PACKAGE_MANAGER_SUBCOMMANDS = new Set(["test", "run", "install", "ci", "build", "lint", "typecheck", "check", "format"]);
/** Script names shown after `npm run` and the like, and targets after `make`. */
const SCRIPT_NAMES = new Set(["test", "build", "lint", "typecheck", "check", "format", "dev", "start", "ci"]);
const MAKE_TARGETS = new Set(["test", "build", "check", "lint", "all", "clean", "install", "format"]);

const SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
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
  make: MAKE_TARGETS,
};

/** Every word a shell summary can contain after its label. */
export const SHELL_SUMMARY_WORDS: ReadonlySet<string> = new Set([
  ...PROGRAMS,
  ...SCRIPT_NAMES,
  ...Object.values(SUBCOMMANDS).flatMap((words) => [...words]),
]);

/** Git options before the subcommand that take a separate argument. */
const GIT_OPTIONS_WITH_ARGUMENT = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace"]);

const PROGRAM_PATH = /^[A-Za-z0-9_./+-]+$/;
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

type Described = { setup: true } | { setup: false; label: string };

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/** One simple command's words, as an allowlisted label; undefined when nothing can be named. */
function describeWords(words: readonly string[]): Described | undefined {
  let index = 0;
  for (;;) {
    while (index < words.length && ASSIGNMENT.test(words[index]!)) index += 1;
    const word = words[index];
    if (!word || !PROGRAM_PATH.test(word)) return undefined;
    const program = basename(word);
    index += 1;
    if (program === "timeout") {
      if (!DURATION.test(words[index] ?? "")) return undefined;
      index += 1;
      continue;
    }
    if (WRAPPERS.has(program)) {
      if ((words[index] ?? "").startsWith("-")) return undefined;
      continue;
    }
    if (SETUP_PROGRAMS.has(program)) return { setup: true };
    if (!PROGRAMS.has(program)) return undefined;
    return { setup: false, label: withSubcommand(program, words.slice(index)) };
  }
}

/** `program`, plus a subcommand (and script name) only when they are on the fixed lists. */
function withSubcommand(program: string, rest: readonly string[]): string {
  if (program === "npx" || program === "bunx") {
    const tool = rest[0];
    return tool && PROGRAMS.has(tool) && !SHELLS.has(tool) ? `${program} ${tool}` : program;
  }
  const allowed = SUBCOMMANDS[program];
  if (!allowed) return program;
  let index = 0;
  while (index < rest.length && rest[index]!.startsWith("-")) {
    index += program === "git" && GIT_OPTIONS_WITH_ARGUMENT.has(rest[index]!) ? 2 : 1;
  }
  const subcommand = rest[index];
  if (!subcommand || !allowed.has(subcommand)) return program;
  const script = rest[index + 1];
  if (subcommand === "run" && PACKAGE_MANAGER_SUBCOMMANDS === allowed && script && SCRIPT_NAMES.has(script)) {
    return `${program} run ${script}`;
  }
  return `${program} ${subcommand}`;
}

/** The first command of a shell script that does the work, skipping `cd dir &&` and the like. */
function describeScript(script: string): string | undefined {
  for (const segment of script.split(/\n|;|&&|\|\||\||&/)) {
    // Redirections and subshells end the words looked at.
    const words = (segment.split(/[<>()`]/, 1)[0] ?? "").trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) continue;
    const described = describeWords(words);
    if (!described) return undefined;
    if (!described.setup) return described.label;
    // Past a heredoc or an open quote, the next "segment" is text, not a command.
    const openQuote = (segment.split('"').length - 1) % 2 === 1 || (segment.split("'").length - 1) % 2 === 1;
    if (openQuote || segment.includes("<<")) return undefined;
  }
  return undefined;
}

/** The script a known shell runs with `-c` (`["bash", "-lc", script]`), if that is what argv is. */
function shellScript(argv: readonly string[]): string | undefined {
  const first = argv[0];
  if (!first || !PROGRAM_PATH.test(first) || !SHELLS.has(basename(first))) return undefined;
  for (let index = 1; index < argv.length && argv[index]!.startsWith("-"); index += 1) {
    if (/^-[a-z]*c[a-z]*$/.test(argv[index]!)) return argv[index + 1];
  }
  return undefined;
}

/**
 * A shell command (a script, or an argv array) as `<label>: <program>` with a known subcommand,
 * or "Running a shell command". Only allowlisted words are ever shown.
 */
export function summarizeShell(command: unknown, label = "Shell"): string {
  let described: string | undefined;
  const text = typeof command === "string" ? command : undefined;
  const argv = asArray(command)?.filter((part): part is string => typeof part === "string");
  if (text !== undefined) {
    described = describeScript(text);
  } else if (argv && argv.length > 0) {
    const script = shellScript(argv);
    if (script !== undefined) {
      described = describeScript(script);
    } else {
      const words = describeWords(argv);
      described = words && !words.setup ? words.label : undefined;
    }
  }
  return described ? `${label}: ${described}` : SUMMARY_SHELL_FALLBACK;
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
