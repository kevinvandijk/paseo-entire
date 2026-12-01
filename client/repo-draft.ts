import { formatCommandLine, parseCommandLine } from "../shared/command-line";
import {
  type RepoSettings,
  type ReviewMode,
  baseReviewArgv,
  repoSettingsSchema,
} from "../shared/settings";

/** The text a person edits for one repository. Commands are typed on one line. */
export interface RepoDraft {
  mode: ReviewMode;
  profile: string;
  command: string;
  statusCommand: string;
  markerFile: string;
  extraPath: string;
}

export type RepoDraftField = keyof RepoDraft;

export type RepoDraftResult =
  | { ok: true; repo: RepoSettings }
  | { ok: false; errors: Partial<Record<RepoDraftField, string>> };

export const PATH_LIST_SEPARATOR = ":";

export function draftFromRepo(repo: RepoSettings): RepoDraft {
  return {
    mode: repo.mode,
    profile: repo.profile ?? "",
    command: repo.command ? formatCommandLine(repo.command) : "",
    statusCommand: repo.statusCommand ? formatCommandLine(repo.statusCommand) : "",
    markerFile: repo.markerFile ?? "",
    extraPath: repo.extraPath.join(PATH_LIST_SEPARATOR),
  };
}

const DRAFT_FIELDS: readonly RepoDraftField[] = [
  "mode",
  "profile",
  "command",
  "statusCommand",
  "markerFile",
  "extraPath",
];

function isDraftField(value: unknown): value is RepoDraftField {
  return typeof value === "string" && (DRAFT_FIELDS as readonly string[]).includes(value);
}

/**
 * Validates a draft into stored settings, or returns one message per field. Only the selected
 * mode's field (profile or command) is validated and saved; the other one is hidden in the editor,
 * so it can neither block a save nor linger in the settings.
 */
export function repoFromDraft(draft: RepoDraft): RepoDraftResult {
  const errors: Partial<Record<RepoDraftField, string>> = {};

  function commandFrom(field: "command" | "statusCommand"): string[] | undefined {
    const line = draft[field].trim();
    if (line === "") return undefined;
    const parsed = parseCommandLine(line);
    if (!parsed.ok) {
      errors[field] = parsed.error;
      return undefined;
    }
    return parsed.argv;
  }

  const candidate = {
    mode: draft.mode,
    profile: draft.mode === "profile" ? draft.profile.trim() || undefined : undefined,
    command: draft.mode === "command" ? commandFrom("command") : undefined,
    statusCommand: commandFrom("statusCommand"),
    markerFile: draft.markerFile.trim() || undefined,
    extraPath: draft.extraPath
      .split(PATH_LIST_SEPARATOR)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  };

  // A review cannot start without a profile in profile mode (Entire may begin its setup), so the
  // editor asks for one before saving.
  if (draft.mode === "profile" && candidate.profile === undefined) {
    errors.profile = "Enter the Entire review profile to run.";
  }

  const parsed = repoSettingsSchema.safeParse(candidate);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const field = issue.path[0];
      if (isDraftField(field) && errors[field] === undefined) errors[field] = issue.message;
    }
  }
  if (Object.keys(errors).length > 0 || !parsed.success) {
    return { ok: false, errors: Object.keys(errors).length > 0 ? errors : { mode: "Check the settings." } };
  }
  return { ok: true, repo: parsed.data };
}

/** One line describing what a review runs for this repository. */
export function describeReviewCommand(repo: RepoSettings): string {
  if (repo.mode === "command" && repo.command === undefined) return "No command set";
  return formatCommandLine(baseReviewArgv(repo));
}
