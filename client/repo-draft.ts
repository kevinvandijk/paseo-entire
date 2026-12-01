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

export function isDraftField(value: unknown): value is RepoDraftField {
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

  // Empty fields are left out, not set to undefined: Zod keeps an undefined key in its output, and
  // Paseo rejects such settings with a bare "Invalid input" because JSON has no undefined.
  const candidate = withoutUndefined({
    mode: draft.mode,
    profile: draft.mode === "profile" ? draft.profile.trim() || undefined : undefined,
    command: draft.mode === "command" ? commandFrom("command") : undefined,
    statusCommand: commandFrom("statusCommand"),
    markerFile: draft.markerFile.trim() || undefined,
    extraPath: draft.extraPath
      .split(PATH_LIST_SEPARATOR)
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  });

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

/** The object without its undefined-valued keys. */
function withoutUndefined<Value extends object>(value: Value): Value {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as Value;
}

/** One line describing what a review runs for this repository. */
export function describeReviewCommand(repo: RepoSettings): string {
  if (repo.mode === "command" && repo.command === undefined) return "No command set";
  return formatCommandLine(baseReviewArgv(repo));
}

/** Field messages from the spec for what the schema alone does not say. */
export const FORM_ERRORS = {
  pathRequired: "Enter the repository's folder.",
  pathAbsolute: "Enter an absolute path.",
  pathMissing: "This folder does not exist on this host.",
  notGit: "This folder is not a git repository.",
  alreadySetUp: "This repository is already set up. Edit it instead.",
  profileRequired: "Enter a profile name.",
  profileSpaces: "Profile names have no spaces.",
  commandRequired: "Enter the command to run.",
} as const;

/**
 * Validates a draft for saving: the spec's required-field messages first, then the settings
 * schema's own. Returns the settings to store, or one message per field.
 */
export function validateRepoDraft(draft: RepoDraft): RepoDraftResult {
  const errors: Partial<Record<RepoDraftField, string>> = {};
  if (draft.mode === "profile") {
    const profile = draft.profile.trim();
    if (profile === "") errors.profile = FORM_ERRORS.profileRequired;
    else if (/\s/.test(profile)) errors.profile = FORM_ERRORS.profileSpaces;
  } else if (draft.command.trim() === "") {
    errors.command = FORM_ERRORS.commandRequired;
  }
  const result = repoFromDraft(draft);
  if (!result.ok) {
    for (const [field, message] of Object.entries(result.errors) as [RepoDraftField, string][]) {
      errors[field] ??= message;
    }
  }
  if (Object.keys(errors).length > 0 || !result.ok) return { ok: false, errors };
  return result;
}

/** The message for a typed path the daemon could not use, from its error code and text. */
export function pathErrorMessage(code: string, message: string): string {
  if (code === "not_a_git_repo") return /is not a directory/.test(message) ? FORM_ERRORS.pathMissing : FORM_ERRORS.notGit;
  if (code === "invalid_input") return FORM_ERRORS.pathAbsolute;
  return message;
}

/** A warning (not an error) when the profile is not among those found in Entire's settings. */
export function unknownProfile(draft: RepoDraft, profiles: readonly string[] | undefined): string | undefined {
  const profile = draft.profile.trim();
  if (draft.mode !== "profile" || !profile || !profiles || profiles.length === 0) return undefined;
  return profiles.includes(profile) ? undefined : profile;
}

/** `Profile: review` or `Custom command`. */
export function modeSummary(repo: RepoSettings): string {
  return repo.mode === "command" ? "Custom command" : repo.profile ? `Profile: ${repo.profile}` : "Entire profile";
}
