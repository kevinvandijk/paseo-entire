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

function quoted(text: string | undefined): string | undefined {
  return text ? `"${oneLine(text, 40)}"` : undefined;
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
      return withTarget("Bash", asString(args.command) && oneLine(asString(args.command)!), ": ");
    case "Grep": {
      const where = asString(args.path);
      const target = quoted(asString(args.pattern));
      return withTarget("Grep", target && (where ? `${target} in ${shortPath(where, checkout)}` : target));
    }
    case "Glob":
      return withTarget("Glob", asString(args.pattern));
    case "LS":
      return withTarget("LS", asString(args.path) && shortPath(asString(args.path)!, checkout));
    case "WebFetch":
      return withTarget("WebFetch", hostOf(asString(args.url)));
    case "WebSearch":
      return withTarget("WebSearch", quoted(asString(args.query)));
    case "Task":
    case "Agent":
      return withTarget("Agent", asString(args.description), ": ");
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

export function summarizeShell(command: unknown): string {
  const text = commandText(command);
  return withTarget("Shell", text && oneLine(text), ": ");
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
      const query = quoted(asString(parsed.query));
      const where = target(parsed.path);
      return withTarget("Search", query && where ? `${query} in ${where}` : (query ?? where));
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
