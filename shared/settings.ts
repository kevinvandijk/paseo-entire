import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * Host-scoped plugin settings: one entry per repository, keyed by the repository's main
 * checkout path. Every worktree of a repository resolves to the same key (through git's common
 * directory), so all its workspaces share one configuration. When git does not record a main
 * checkout (bare repositories, `--separate-git-dir`), the key is the shared git directory.
 *
 * Commands are argv arrays. They are started directly, never through a shell, and only ever come
 * from these settings: nothing from a workspace is interpolated into them.
 */

const MAX_ARGUMENTS = 128;
const MAX_ARGUMENT_LENGTH = 4096;

/** Entire profile names are passed as one argument after `--profile`; they cannot start with `-`. */
export const PROFILE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

const argumentSchema = z
  .string()
  .max(MAX_ARGUMENT_LENGTH, "An argument is too long.")
  .refine((value) => !/[\0\r\n]/.test(value), "Arguments cannot contain line breaks or NUL.");

export const argvSchema = z
  .array(argumentSchema)
  .min(1, "Enter a command.")
  .max(MAX_ARGUMENTS, "The command has too many arguments.")
  .refine((argv) => (argv[0] ?? "").trim().length > 0, "The program name is empty.");

export const profileNameSchema = z
  .string()
  .trim()
  .max(100, "The profile name is too long.")
  .regex(PROFILE_NAME_PATTERN, "Use letters, digits, dots, dashes and underscores.");

/** A path inside the git directory, such as `review-gate/round.lock`. */
export const markerFileSchema = z
  .string()
  .trim()
  .min(1, "Enter a path.")
  .max(1024, "The path is too long.")
  .refine((path) => !isAbsolutePath(path) && !path.startsWith("~"), "Use a path relative to the git directory.")
  .refine((path) => !path.split(/[\\/]/).includes(".."), "The path cannot contain \"..\".")
  .refine((path) => path.split(/[\\/]/).some((part) => part !== "" && part !== "."), "Enter a file path.")
  .refine((path) => !path.includes("\0"), "The path contains a NUL character.");

/** One directory added in front of PATH. Absolute, and free of the PATH separator. */
export const pathEntrySchema = z
  .string()
  .trim()
  .min(1, "Enter a directory.")
  .max(1024, "The path is too long.")
  .refine((path) => path.startsWith("/"), "Use an absolute path (\"~\" is not expanded).")
  .refine((path) => !path.includes(":"), "A PATH entry cannot contain \":\".")
  .refine((path) => !path.includes("\0"), "The path contains a NUL character.");

/** The longest repository label the settings hold. */
export const LABEL_MAX_LENGTH = 200;

/**
 * A repository label as it can be saved: trimmed, and cut with "…" when longer than the limit (a
 * generated one, from a very long folder name or remote, cannot be edited in the form).
 */
export function fitLabel(label: string | undefined): string | undefined {
  const trimmed = label?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= LABEL_MAX_LENGTH) return trimmed;
  let kept = "";
  // By code point, so a character outside the BMP is never split.
  for (const character of trimmed) {
    if (kept.length + character.length > LABEL_MAX_LENGTH - 1) break;
    kept += character;
  }
  return `${kept.trimEnd()}…`;
}

export const repoKeySchema = z
  .string()
  .min(1)
  .refine(isAbsolutePath, "A repository key is the absolute path of its main checkout.");

export const reviewModeSchema = z.enum(["profile", "command"]);
export type ReviewMode = z.infer<typeof reviewModeSchema>;

export const repoSettingsSchema = z
  .object({
    /** `profile` runs `entire review [--profile <profile>]`; `command` runs `command`. */
    mode: reviewModeSchema.default("profile"),
    /**
     * Entire review profile. Optional here so an empty entry parses, but required to start a review:
     * without one Entire may begin its interactive setup.
     */
    profile: profileNameSchema.optional(),
    /** Custom run command (for example a gate that wraps `entire review`). */
    command: argvSchema.optional(),
    /** Optional command that prints the gate's status as JSON. */
    statusCommand: argvSchema.optional(),
    /** Optional file, relative to the workspace's git directory, that exists while a round runs. */
    markerFile: markerFileSchema.optional(),
    /** Directories put in front of PATH for every command run for this repository. */
    extraPath: z.array(pathEntrySchema).max(32, "Too many PATH entries.").default([]),
    /** How the repository is shown (`owner/name` from its remote, else its folder), saved with it. */
    label: z.string().trim().max(LABEL_MAX_LENGTH).optional(),
  })
  .superRefine((repo, context) => {
    if (repo.mode === "command" && repo.command === undefined) {
      context.addIssue({
        code: "custom",
        path: ["command"],
        message: "Enter the command to run, or switch to an Entire profile.",
      });
    }
  });

export type RepoSettings = z.output<typeof repoSettingsSchema>;
export type RepoSettingsInput = z.input<typeof repoSettingsSchema>;

export const entireSettingsSchema = z.object({
  repos: z.record(repoKeySchema, repoSettingsSchema).default({}),
});

export type EntireSettings = z.output<typeof entireSettingsSchema>;

export const entireSettings = defineSettings({
  id: "repos",
  scope: "host",
  version: 1,
  schema: entireSettingsSchema,
});

/** Where a settings document breaks a rule (a path such as `["repos", key, "statusCommand"]`), and why. */
export interface SettingsIssue {
  path: readonly (string | number)[];
  message: string;
}

export type SettingsWriteCheck = { ok: true; values: EntireSettings } | { ok: false; issue: SettingsIssue };

/**
 * Applies the checks Paseo makes before it stores this settings document, so a save it would
 * reject is caught here with the field it is about: Paseo reports only the bare messages, such as
 * "Invalid input". Its write RPC takes JSON values; the daemon then parses them with the schema and
 * requires the parsed values to be JSON as well. A key whose value is `undefined` fails that check.
 */
export function checkSettingsWrite(values: unknown): SettingsWriteCheck {
  const sent = jsonIssue(values);
  if (sent) return { ok: false, issue: sent };
  const parsed = entireSettingsSchema.safeParse(values);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const path = (first?.path ?? []).map((part) => (typeof part === "symbol" ? String(part) : part));
    // A bad repository key comes as "Invalid key in record", with the key's own rule nested.
    const message = (first?.code === "invalid_key" ? first.issues[0]?.message : undefined) ?? first?.message ?? "Invalid settings.";
    return { ok: false, issue: { path, message } };
  }
  const stored = jsonIssue(parsed.data);
  if (stored) return { ok: false, issue: stored };
  return { ok: true, values: parsed.data };
}

/** The first value that is not JSON, with its path; then Zod's own JSON check, as Paseo runs it. */
function jsonIssue(value: unknown): SettingsIssue | undefined {
  const found = firstNonJson(value, []);
  if (found) return found;
  const parsed = z.json().safeParse(value);
  return parsed.success ? undefined : { path: [], message: parsed.error.issues[0]?.message ?? "Not a JSON value." };
}

function firstNonJson(value: unknown, path: readonly (string | number)[]): SettingsIssue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return undefined;
  if (typeof value === "number") return Number.isFinite(value) ? undefined : { path, message: "Not a finite number." };
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const found = firstNonJson(value[index], [...path, index]);
      if (found) return found;
    }
    return undefined;
  }
  if (typeof value === "object" && isPlainObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const found = firstNonJson(item, [...path, key]);
      if (found) return found;
    }
    return undefined;
  }
  return { path, message: value === undefined ? "It has no value (undefined), which settings cannot store." : "Not a JSON value." };
}

function isPlainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** Settings for a repository, or undefined when it has not been configured. */
export function repoSettingsFor(
  settings: EntireSettings,
  repoKey: string,
): RepoSettings | undefined {
  return Object.prototype.hasOwnProperty.call(settings.repos, repoKey)
    ? settings.repos[repoKey]
    : undefined;
}

/** The argv a review starts with, before run-specific arguments are added. */
export function baseReviewArgv(repo: RepoSettings): string[] {
  if (repo.mode === "command") {
    if (repo.command === undefined) throw new Error("A command-mode repository has no command.");
    return [...repo.command];
  }
  return repo.profile ? ["entire", "review", "--profile", repo.profile] : ["entire", "review"];
}
