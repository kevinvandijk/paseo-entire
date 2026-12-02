import path from "node:path";
import type { CheckResult } from "../../shared/run-state";
import type { EntireStatus } from "./entire-cli";

/**
 * The `codex_hooks` part of `entire status --json` (Entire CLI 0.13.2 to 0.13.5), as check items.
 *
 * Entire inspects two hooks files: this checkout's own `.codex/hooks.json` (`worktree_path`) and
 * the one Codex runs here (`discovered_path`). In a linked worktree Codex runs the main checkout's
 * file. Entire reports at most one state, in this order: discovery and the discovered file's
 * problems, `out_of_date`, `trust_review_needed`, then `worktree_path_not_discovered`, which it
 * reports only when the discovered file has Entire's current hooks with approval records. Entire
 * reads approval records only by their keys: it never checks the saved hashes.
 */

export type CodexHooksStatus = NonNullable<EntireStatus["codex_hooks"]>;

/** States older Entire versions used for hooks without problems. */
const HEALTHY_STATES = new Set(["ok", "up_to_date", "current", "installed", "not_applicable"]);

/** States where Codex may not run Entire's hooks at all, so checking their trust says nothing. */
const BROKEN_STATES = new Set([
  "inactive_in_worktree",
  "malformed_worktree",
  "unavailable_worktree",
  "malformed_discovered",
  "unavailable_discovered",
  "project_layer_missing",
  "discovery_unresolved",
]);

const KNOWN_STATES = new Set([
  ...HEALTHY_STATES,
  ...BROKEN_STATES,
  "worktree_path_not_discovered",
  "out_of_date",
  "trust_review_needed",
]);

export function isKnownCodexHooksState(state: string): boolean {
  return KNOWN_STATES.has(state);
}

/** Whether Entire reports this state as a problem: it is not healthy and not a quiet note. */
export function isCodexHooksProblem(state: string): boolean {
  return !HEALTHY_STATES.has(state) && state !== "worktree_path_not_discovered";
}

/** Whether Codex may skip Entire's hooks in this state, which makes a trust check pointless. */
export function isBrokenCodexHooksState(state: string): boolean {
  return BROKEN_STATES.has(state);
}

/** The hooks file Codex runs here according to Entire, when it named an absolute path. */
export function discoveredHooksFile(hooks: CodexHooksStatus | undefined): string | undefined {
  const file = hooks?.discovered_path;
  return file && path.isAbsolute(file) ? file : undefined;
}

function absolute(file: string | undefined): string | undefined {
  return file && path.isAbsolute(file) ? file : undefined;
}

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

function jsonEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  if (Array.isArray(left) !== Array.isArray(right)) return false;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => jsonEqual(item, right[index]));
  }
  const leftEntries = Object.entries(left);
  const rightRecord = right as Record<string, unknown>;
  return (
    leftEntries.length === Object.keys(rightRecord).length &&
    leftEntries.every(([key, value]) => Object.prototype.hasOwnProperty.call(rightRecord, key) && jsonEqual(value, rightRecord[key]))
  );
}

/** Whether two hooks files hold the same hooks: equal JSON when both parse, else equal text. */
export function sameHooksContent(left: string, right: string): boolean {
  const a = parseJson(left);
  const b = parseJson(right);
  if (a.ok && b.ok) return jsonEqual(a.value, b.value);
  return left === right;
}

/** Entire's error text, on one line and bounded, as a clause: ` (reason)`. */
function reason(error: string | undefined): string {
  const line = error?.split("\n")[0]?.trim();
  if (!line) return "";
  return ` (${line.length > 300 ? `${line.slice(0, 299)}…` : line})`;
}

const DOCTOR = "entire doctor";
const NOT_RECORDED = "Codex reviewers may run without Entire recording them.";

function notice(level: CheckResult["level"], title: string, detail: string, command?: string): CheckResult {
  return { id: "codex-hooks", level, title, detail, ...(command ? { command } : {}) };
}

/**
 * The check item for a `codex_hooks` state, or undefined when there is nothing to say.
 * `trust_review_needed` is not handled here: the Codex trust check reports it.
 */
export async function codexHooksNotice(
  hooks: CodexHooksStatus,
  options: {
    readFile(file: string): Promise<string | null>;
    /** The `cd '…' && codex` command that saves Codex trust for this checkout. */
    trustCommand: string;
  },
): Promise<CheckResult | undefined> {
  const state = hooks.state;
  if (!state || HEALTHY_STATES.has(state) || state === "trust_review_needed") return undefined;
  const own = absolute(hooks.worktree_path) ?? "this checkout's .codex/hooks.json";
  const discovered = discoveredHooksFile(hooks) ?? "the hooks file Codex loads";
  const error = reason(hooks.error);

  switch (state) {
    case "worktree_path_not_discovered": {
      const ownFile = absolute(hooks.worktree_path);
      const discoveredFile = discoveredHooksFile(hooks);
      const [ownText, discoveredText] = await Promise.all([
        ownFile ? options.readFile(ownFile) : Promise.resolve(null),
        discoveredFile ? options.readFile(discoveredFile) : Promise.resolve(null),
      ]);
      if (ownText === null || discoveredText === null) {
        const unreadable = discoveredText === null ? discovered : own;
        return notice(
          "info",
          "Could not compare this worktree's Codex hooks",
          discoveredFile
            ? `Codex runs the hooks in ${discovered}, not ${own}. Entire Reviews could not read ${unreadable}, so it cannot tell whether the two match.`
            : `Codex runs another hooks file than ${own}, and Entire did not name it, so Entire Reviews cannot compare the two.`,
        );
      }
      if (sameHooksContent(ownText, discoveredText)) return undefined;
      return {
        id: "codex-hooks-worktree",
        level: "warning",
        title: "This worktree's Codex hooks differ from the main checkout's",
        detail: `Codex runs the hooks in ${discovered}, not ${own}, so Entire records Codex reviewers according to the main checkout's file. To use this worktree's version, update the main checkout's file to match, then run codex once in this repo and accept the prompts.`,
        command: options.trustCommand,
      };
    }
    case "out_of_date": {
      const missing = (hooks.missing_hooks ?? []).filter((hook) => hook.trim() !== "");
      const shown = missing.length > 5 ? [...missing.slice(0, 5), `${missing.length - 5} more`] : missing;
      const list = shown.length > 0 ? ` (${shown.join(", ")})` : "";
      return notice(
        "warning",
        "Entire's Codex hooks are out of date",
        `Some of Entire's current hooks are missing from ${discovered}${list}, so Entire may not record Codex reviewers fully. Run entire doctor for the fix, then run codex once in this repo and accept the prompts.`,
        DOCTOR,
      );
    }
    case "inactive_in_worktree":
      return notice(
        "warning",
        "Entire's Codex hooks are not active in this worktree",
        `Codex runs the hooks in ${discovered}, not ${own}, and that file has no Entire hooks. Codex reviewers will run, but Entire will not record them. Run entire doctor for the fix.`,
        DOCTOR,
      );
    case "malformed_worktree":
      return notice(
        "warning",
        "This checkout's Codex hooks file is not valid",
        `Entire could not parse ${own}${error}. ${NOT_RECORDED} Run entire doctor for the fix.`,
        DOCTOR,
      );
    case "unavailable_worktree":
      return notice(
        "warning",
        "Could not read this checkout's Codex hooks file",
        `Entire could not inspect ${own}${error}. ${NOT_RECORDED} Run entire doctor for details.`,
        DOCTOR,
      );
    case "malformed_discovered":
      return notice(
        "warning",
        "The hooks file Codex loads is not valid",
        `Entire could not parse ${discovered}${error}. ${NOT_RECORDED} Run entire doctor for the fix.`,
        DOCTOR,
      );
    case "unavailable_discovered":
      return notice(
        "warning",
        "Could not read the hooks file Codex loads",
        `Entire could not inspect ${discovered}${error}. ${NOT_RECORDED} Run entire doctor for details.`,
        DOCTOR,
      );
    case "project_layer_missing":
      return notice(
        "warning",
        "This worktree has no .codex folder",
        `Codex builds this checkout's project settings from that folder, so it may not run Entire's hooks from ${discovered}. ${NOT_RECORDED} Run entire doctor for the fix.`,
        DOCTOR,
      );
    case "discovery_unresolved":
      return notice(
        "warning",
        "Entire cannot tell which hooks file Codex loads here",
        `Entire could not work it out for this checkout${reason(hooks.error?.replace(/^Codex hook discovery is unresolved:\s*/, ""))}. ${NOT_RECORDED} Run entire doctor for details.`,
        DOCTOR,
      );
    default:
      return notice(
        "info",
        `Entire reports the Codex hooks as "${state.replace(/_/g, " ")}"`,
        "Entire Reviews does not know this state. Run entire doctor for details.",
        DOCTOR,
      );
  }
}
