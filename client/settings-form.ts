import type { RepoInspection } from "../shared/rpc";
import { type EntireSettings, type ReviewMode, type SettingsIssue, checkSettingsWrite, fitLabel, repoSettingsFor } from "../shared/settings";
import { copy } from "./copy";
import { FORM_ERRORS, type RepoDraft, type RepoDraftField, isDraftField, validateRepoDraft } from "./repo-draft";

/**
 * The settings form's save flow, kept free of React: validate the visible fields, inspect a new
 * repository's folder, then save against the revision the form is based on. The screen runs all
 * of it inside its save guard, so closing waits for the inspection as well as the save.
 */

export type FormTarget = { kind: "add"; path: string } | { kind: "edit"; key: string };
export type FormField = RepoDraftField | "path";
export type FormErrors = Partial<Record<FormField, string>>;

/** The settings values and revision a form saves against; refreshed when the person reloads. */
export interface FormBase {
  values: EntireSettings;
  revision: string;
}

export type InspectOutcome = { inspection: RepoInspection } | { error: string };
// Named so generic arguments stay capitalized for the client audit.
type Saved = boolean;

/**
 * The fields the form shows for a mode. The status command and the marker show in both modes:
 * the engine uses them for either, and a repository saved with them must stay editable.
 */
export function visibleFields(mode: ReviewMode): readonly RepoDraftField[] {
  return mode === "profile"
    ? ["mode", "profile", "statusCommand", "markerFile", "extraPath"]
    : ["mode", "command", "statusCommand", "markerFile", "extraPath"];
}

export type SubmitOutcome =
  /** `message` names the field when the whole document failed Paseo's write checks. */
  | { kind: "invalid"; errors: FormErrors; message?: string; inspection?: RepoInspection }
  | { kind: "saved"; key: string; inspection?: RepoInspection }
  | { kind: "failed"; inspection?: RepoInspection };

export async function submitRepoForm(input: {
  target: FormTarget;
  draft: RepoDraft;
  path: string;
  base: FormBase;
  /** The latest inspection, for an edited repository's label. */
  inspection?: RepoInspection | null;
  inspect(path: string): Promise<InspectOutcome>;
  save(values: EntireSettings, revision: string): Promise<Saved>;
}): Promise<SubmitOutcome> {
  const validated = validateRepoDraft(input.draft);
  const errors: FormErrors = {};
  if (!validated.ok) {
    // Only fields the form shows can block a save.
    const visible = visibleFields(input.draft.mode);
    for (const [field, message] of Object.entries(validated.errors) as [RepoDraftField, string][]) {
      if (visible.includes(field)) errors[field] = message;
    }
  }

  let key: string | undefined;
  let label: string | undefined;
  let inspection: RepoInspection | undefined;
  if (input.target.kind === "edit") {
    key = input.target.key;
    label = fitLabel(input.inspection?.label ?? input.base.values.repos[key]?.label);
  } else if (!input.path.trim()) {
    errors.path = FORM_ERRORS.pathRequired;
  } else {
    const outcome = await input.inspect(input.path);
    if ("error" in outcome) {
      errors.path = outcome.error;
    } else {
      inspection = outcome.inspection;
      if (repoSettingsFor(input.base.values, inspection.repo.key)) errors.path = FORM_ERRORS.alreadySetUp;
      else {
        key = inspection.repo.key;
        label = fitLabel(inspection.label);
      }
    }
  }

  const extra = inspection ? { inspection } : {};
  if (Object.keys(errors).length > 0 || !validated.ok || !key) return { kind: "invalid", errors, ...extra };
  const values: EntireSettings = {
    ...input.base.values,
    repos: { ...input.base.values.repos, [key]: { ...validated.repo, ...(label ? { label } : {}) } },
  };
  const saved = await saveSettingsDocument(values, input.base.revision, input.save, key);
  if (saved.kind === "saved") return { kind: "saved", key, ...extra };
  if (saved.kind === "failed") return { kind: "failed", ...extra };
  // The problem shows under its field when the form shows that field, and always in the message.
  const field = issueField(saved.issue, key);
  const fieldErrors: FormErrors = field && visibleFields(input.draft.mode).includes(field) ? { [field]: saved.issue.message } : {};
  return { kind: "invalid", errors: fieldErrors, message: saved.message, ...extra };
}

export type DocumentSaveOutcome =
  | { kind: "saved" }
  | { kind: "failed" }
  | { kind: "invalid"; issue: SettingsIssue; message: string };

/**
 * Saves the whole settings document after the checks Paseo applies to a write, so a document it
 * would reject is never sent and the message names the field instead of a bare "Invalid input".
 * `currentKey` is the repository the form edits; issues in other repositories name their key.
 */
export async function saveSettingsDocument(
  values: EntireSettings,
  revision: string,
  save: (values: EntireSettings, revision: string) => Promise<Saved>,
  currentKey?: string,
): Promise<DocumentSaveOutcome> {
  const checked = checkSettingsWrite(values);
  if (!checked.ok) return { kind: "invalid", issue: checked.issue, message: copy.settings.notSaved(describeSettingsIssue(checked.issue, currentKey)) };
  return (await save(values, revision)) ? { kind: "saved" } : { kind: "failed" };
}

/** The form field an issue is about, when it is in the repository the form edits. */
function issueField(issue: SettingsIssue, currentKey: string): RepoDraftField | undefined {
  const [section, repoKey, field] = issue.path;
  return section === "repos" && repoKey === currentKey && isDraftField(field) ? field : undefined;
}

/**
 * The field a settings issue is about, in the form's own words: "Status command: Enter a command.",
 * or "/tmp/other › Status command: Enter a command." for another repository's entry.
 */
export function describeSettingsIssue(issue: SettingsIssue, currentKey?: string): string {
  const [section, repoKey, field, ...rest] = issue.path;
  if (section !== "repos" || typeof repoKey !== "string") {
    const where = issue.path.join(" › ");
    return where ? `${where}: ${issue.message}` : issue.message;
  }
  const repository = repoKey === currentKey ? [] : [repoKey];
  if (field === undefined) return `${[copy.settings.fieldNames.repository, ...repository].join(" ")}: ${issue.message}`;
  const names: Record<string, string> = copy.settings.fieldNames;
  const name = typeof field === "string" && Object.prototype.hasOwnProperty.call(names, field) ? names[field]! : String(field);
  const entry = typeof rest[0] === "number" ? ` (${copy.settings.entry(rest[0] + 1)})` : "";
  return `${[...repository, `${name}${entry}`].join(" › ")}: ${issue.message}`;
}

/** One read of the stored settings: values and revision together (Paseo's settings read RPC). */
export type SettingsRead =
  | { status: "ready"; revision: string; values: unknown }
  | { status: "invalid"; revision: string; error: string };

/**
 * What "Reload" makes the draft's new base: exactly the snapshot one atomic read returned.
 * Nothing that arrives after that read is ever adopted, so a later change still makes the save
 * fail with a conflict instead of being overwritten by the draft.
 */
export async function reloadBase(
  read: () => Promise<SettingsRead>,
  parse: (values: unknown) => EntireSettings,
): Promise<{ base: FormBase } | { error: string }> {
  let result: SettingsRead;
  try {
    result = await read();
  } catch (failure) {
    return { error: failure instanceof Error ? failure.message : String(failure) };
  }
  if (result.status !== "ready") return { error: result.error };
  try {
    return { base: { values: parse(result.values), revision: result.revision } };
  } catch (failure) {
    return { error: failure instanceof Error ? failure.message : String(failure) };
  }
}
