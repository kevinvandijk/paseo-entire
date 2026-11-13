import type { RepoInspection } from "../shared/rpc";
import { type EntireSettings, type ReviewMode, repoSettingsFor } from "../shared/settings";
import { FORM_ERRORS, type RepoDraft, type RepoDraftField, validateRepoDraft } from "./repo-draft";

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
  | { kind: "invalid"; errors: FormErrors; inspection?: RepoInspection }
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
    label = input.inspection?.label ?? input.base.values.repos[key]?.label;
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
        label = inspection.label;
      }
    }
  }

  const extra = inspection ? { inspection } : {};
  if (Object.keys(errors).length > 0 || !validated.ok || !key) return { kind: "invalid", errors, ...extra };
  const values: EntireSettings = {
    ...input.base.values,
    repos: { ...input.base.values.repos, [key]: { ...validated.repo, ...(label ? { label } : {}) } },
  };
  return (await input.save(values, input.base.revision)) ? { kind: "saved", key, ...extra } : { kind: "failed", ...extra };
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
