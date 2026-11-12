import { type PluginSurfaceProps, type SettingsState, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  Modal,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import { type RepoInspection, inspectRepoRpc } from "../shared/rpc";
import { type ReviewMode, entireSettings, repoSettingsFor, repoSettingsSchema } from "../shared/settings";
import { copy } from "./copy";
import { displayPath, homeOf } from "./format";
import {
  type RepoDraft,
  type RepoDraftField,
  FORM_ERRORS,
  describeReviewCommand,
  draftFromRepo,
  modeSummary,
  pathErrorMessage,
  repoFromDraft,
  unknownProfile,
  validateRepoDraft,
} from "./repo-draft";
import { createSaveGuard } from "./save-guard";
import { subscribeSetup, takeSetup } from "./store";
import { Button, ErrorLine, TextButton, UiProvider, useText, useUi } from "./ui-kit";
import { ENTIRE_DOCS_URL } from "./panel/setup";

type SettingsSchema = typeof entireSettings.schema;
type ReadySettings = Extract<SettingsState<SettingsSchema>, { status: "ready" }>;
type MaybeText = string | null;
type FormTarget = { kind: "add"; path: string } | { kind: "edit"; key: string };
type MaybeTarget = FormTarget | null;
type MaybeInspection = RepoInspection | null;

const MODE_OPTIONS: readonly { label: string; value: ReviewMode }[] = [
  { label: copy.settings.entireProfile, value: "profile" },
  { label: copy.settings.customCommand, value: "command" },
];

/** The "Repositories" settings screen: the list, and the add or edit form in its place. */
export function SettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const ui = useMemo(() => ({ theme, compact: layout.compact, width: "regular" as const }), [theme, layout.compact]);
  return (
    <UiProvider value={ui}>
      <SettingsBody />
    </UiProvider>
  );
}

function SettingsBody() {
  const settings = useSettings(entireSettings);
  const text = useText();
  const [target, setTarget] = useState<MaybeTarget>(null);

  // "Set up this repository" from the panel hands its folder over through the client store.
  useEffect(() => {
    const take = () => {
      const directory = takeSetup();
      if (directory) setTarget({ kind: "add", path: directory });
    };
    take();
    return subscribeSetup(take);
  }, []);

  if (settings.status === "loading") return <Text style={text.secondary}>{copy.settings.loading}</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={copy.settings.repositories}>
        <ErrorLine message={settings.error} />
        <SettingsCard>
          <SettingsAction label={copy.settings.reload} actionLabel={copy.settings.reload} onPress={() => void settings.reload()} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label={copy.settings.restoreHint}
              actionLabel={copy.settings.restoreDefaults}
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }
  if (target) {
    return <RepoForm key={target.kind === "add" ? `add:${target.path}` : `edit:${target.key}`} target={target} settings={settings} onClose={() => setTarget(null)} onEdit={(key) => setTarget({ kind: "edit", key })} />;
  }
  return <RepoList settings={settings} onAdd={() => setTarget({ kind: "add", path: "" })} onEdit={(key) => setTarget({ kind: "edit", key })} />;
}

function repoLabelFor(settings: ReadySettings, key: string): string {
  return settings.values.repos[key]?.label || key.split("/").filter(Boolean).at(-1) || key;
}

function RepoList({ settings, onAdd, onEdit }: { settings: ReadySettings; onAdd(): void; onEdit(key: string): void }) {
  const text = useText();
  const keys = useMemo(
    () => Object.keys(settings.values.repos).sort((a, b) => repoLabelFor(settings, a).localeCompare(repoLabelFor(settings, b))),
    [settings],
  );
  return (
    <View style={{ gap: 16 }}>
      <Text style={text.secondary}>{copy.settings.intro}</Text>
      <SettingsSection title={copy.settings.repositories}>
        <SettingsCard>
          {keys.map((key) => {
            const repo = settings.values.repos[key]!;
            return (
              <SettingsAction
                key={key}
                label={repoLabelFor(settings, key)}
                hint={`${displayPath(key, { home: homeOf(key) })} · ${modeSummary(repo)}`}
                actionLabel={copy.settings.edit}
                onPress={() => onEdit(key)}
              />
            );
          })}
          <SettingsAction
            label={copy.settings.addRepository}
            {...(keys.length === 0 ? { hint: copy.settings.empty } : {})}
            actionLabel={copy.settings.add}
            onPress={onAdd}
          />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title={copy.settings.goodToKnow}>
        <View style={{ gap: 6 }}>
          {[copy.settings.hooksNote, copy.settings.metadataNote, copy.settings.codexNote].map((note) => (
            <Text key={note} style={text.secondary}>{`• ${note}`}</Text>
          ))}
          <Text style={text.secondary}>{copy.settings.sourceNote}</Text>
          <ExternalLink href={ENTIRE_DOCS_URL}>{copy.settings.entireDocs}</ExternalLink>
        </View>
      </SettingsSection>
    </View>
  );
}

function RepoForm({
  target,
  settings,
  onClose,
  onEdit,
}: {
  target: FormTarget;
  settings: ReadySettings;
  onClose(): void;
  onEdit(key: string): void;
}) {
  const text = useText();
  const { theme } = useUi();
  const toast = useToast();
  const inspect = useRpc(inspectRepoRpc);
  const pathInput = useRef<SettingsInputHandle>(null);
  // The revision the form opened with, so a save never overwrites newer changes.
  const [base] = useState(() => ({ values: settings.values, revision: settings.revision }));
  const editing = target.kind === "edit";
  const [path, setPath] = useState(target.kind === "add" ? target.path : target.key);
  const [draft, setDraft] = useState<RepoDraft>(() => {
    const existing = editing ? base.values.repos[target.key] : undefined;
    return draftFromRepo(existing ?? repoSettingsSchema.parse({}));
  });
  const [errors, setErrors] = useState<Partial<Record<RepoDraftField | "path", string>>>({});
  const [inspection, setInspection] = useState<MaybeInspection>(null);
  const [saving, setSaving] = useState(false);
  // Closing or discarding waits for a pending save, so it cannot persist a discarded draft.
  const [saveGuard] = useState(() => createSaveGuard(setSaving));
  const busy = saving || settings.saving;
  const close = saveGuard.guard(onClose);
  const [removing, setRemoving] = useState(false);
  const [saveError, setSaveError] = useState<MaybeText>(null);

  const runInspection = useCallback(
    async (value: string): Promise<{ inspection: RepoInspection } | { error: string } | undefined> => {
      const trimmed = value.trim();
      if (!trimmed) return undefined;
      let outcome: { inspection: RepoInspection } | { error: string };
      if (!trimmed.startsWith("/")) {
        outcome = { error: FORM_ERRORS.pathAbsolute };
      } else {
        try {
          const result = await inspect({ path: trimmed });
          outcome = result.ok
            ? { inspection: result.inspection }
            : { error: pathErrorMessage(result.error.code, result.error.message) };
        } catch (failure) {
          outcome = { error: failure instanceof Error ? failure.message : String(failure) };
        }
      }
      if ("inspection" in outcome) {
        setInspection(outcome.inspection);
        setErrors(({ path: _path, ...rest }) => rest);
      } else {
        const message = outcome.error;
        setInspection(null);
        setErrors((current) => ({ ...current, path: message }));
      }
      return outcome;
    },
    [inspect],
  );

  // SettingsInput has no blur event: inspect once typing pauses (and on Save).
  useEffect(() => {
    if (!path.trim()) {
      setInspection(null);
      return undefined;
    }
    const timer = setTimeout(() => void runInspection(path), 600);
    return () => clearTimeout(timer);
  }, [path, runInspection]);

  // A prefilled folder that is already set up opens that repository's form instead.
  useEffect(() => {
    if (!editing && inspection && repoSettingsFor(base.values, inspection.repo.key) && target.kind === "add" && target.path) {
      onEdit(inspection.repo.key);
    }
  }, [editing, inspection, base.values, target, onEdit]);

  const change = useCallback((field: RepoDraftField) => (value: string) => setDraft((current) => ({ ...current, [field]: value })), []);

  const save = async () => {
    if (saveGuard.saving) return;
    setSaveError(null);
    const validated = validateRepoDraft(draft);
    const nextErrors: Partial<Record<RepoDraftField | "path", string>> = validated.ok ? {} : { ...validated.errors };
    let key = editing ? target.key : undefined;
    let label = editing ? base.values.repos[target.key]?.label : undefined;
    if (!editing) {
      const outcome = path.trim() ? await runInspection(path) : undefined;
      if (!outcome) nextErrors.path = FORM_ERRORS.pathRequired;
      else if ("error" in outcome) nextErrors.path = outcome.error;
      else if (repoSettingsFor(base.values, outcome.inspection.repo.key)) nextErrors.path = FORM_ERRORS.alreadySetUp;
      else {
        key = outcome.inspection.repo.key;
        label = outcome.inspection.label;
      }
    } else if (inspection) {
      label = inspection.label;
    }
    setErrors(nextErrors);
    if (!validated.ok || Object.keys(nextErrors).length > 0 || !key) return;
    const values = { ...base.values, repos: { ...base.values.repos, [key]: { ...validated.repo, ...(label ? { label } : {}) } } };
    if (await saveGuard.run(() => settings.save(values, base.revision))) {
      toast.show(copy.settings.saved, { variant: "success" });
      onClose();
    } else {
      setSaveError(settings.saveError ?? "The settings could not be saved.");
    }
  };

  const remove = async () => {
    if (!editing) return;
    const repos = { ...base.values.repos };
    delete repos[target.key];
    if (await saveGuard.run(() => settings.save({ ...base.values, repos }, base.revision))) {
      setRemoving(false);
      onClose();
    } else {
      setRemoving(false);
      setSaveError(settings.saveError ?? "The settings could not be saved.");
    }
  };

  const preview = useMemo(() => {
    const result = repoFromDraft(draft);
    return result.ok ? describeReviewCommand(result.repo) : null;
  }, [draft]);
  const unknown = unknownProfile(draft, inspection?.profiles);
  const label = editing ? repoLabelFor(settings, target.key) : (inspection?.label ?? "");
  const home = homeOf(path);

  return (
    <View style={{ gap: 16 }}>
      <TextButton label={copy.settings.back} icon="ChevronLeft" onPress={close} disabled={busy} />

      <SettingsSection title={copy.settings.repository}>
        <SettingsCard>
          {editing ? (
            <SettingsRow label={copy.settings.mainCheckout} hint={copy.settings.mainCheckoutHint}>
              <Text selectable style={text.body}>
                {target.key}
              </Text>
            </SettingsRow>
          ) : (
            <SettingsInput
              ref={pathInput}
              label={copy.settings.mainCheckout}
              hint={copy.settings.mainCheckoutHint}
              initialValue={path}
              placeholder="/Users/you/dev/acme/api"
              error={errors.path ?? null}
              disabled={busy}
              onChangeText={setPath}
            />
          )}
        </SettingsCard>
        {inspection ? (
          <View style={{ gap: 2, paddingHorizontal: 4, paddingTop: 6 }}>
            <Text style={text.secondary}>{copy.settings.found(inspection.label, inspection.profiles)}</Text>
            {!inspection.entireSettingsFound ? <Text style={text.warning}>{copy.settings.noEntireSettings}</Text> : null}
            {inspection.repo.isWorktree && !editing ? (
              <Text style={text.secondary}>{copy.settings.savedForMain(displayPath(inspection.repo.key, { ...(home ? { home } : {}) }))}</Text>
            ) : null}
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title={copy.settings.reviewCommand}>
        <SettingsCard>
          <SettingsSelect
            label={copy.settings.runs}
            hint={draft.mode === "profile" ? copy.settings.profileModeHint : copy.settings.commandModeHint}
            value={draft.mode}
            options={MODE_OPTIONS}
            disabled={busy}
            error={errors.mode ?? null}
            onValueChange={(mode) => setDraft((current) => ({ ...current, mode }))}
          />
          {draft.mode === "profile" ? (
            <SettingsInput
              key="profile"
              label={copy.settings.profile}
              hint={copy.settings.profilesFound(inspection?.profiles ?? [])}
              initialValue={draft.profile}
              placeholder="review"
              disabled={busy}
              error={errors.profile ?? null}
              onChangeText={change("profile")}
            />
          ) : (
            <>
              <SettingsInput
                key="command"
                label={copy.settings.command}
                hint={copy.settings.commandHint}
                initialValue={draft.command}
                placeholder="scripts/review-gate run"
                disabled={busy}
                error={errors.command ?? null}
                onChangeText={change("command")}
              />
              <SettingsInput
                key="status"
                label={copy.settings.statusCommand}
                hint={copy.settings.statusCommandHint}
                initialValue={draft.statusCommand}
                placeholder="scripts/review-gate status"
                disabled={busy}
                error={errors.statusCommand ?? null}
                onChangeText={change("statusCommand")}
              />
              <SettingsInput
                key="marker"
                label={copy.settings.marker}
                hint={copy.settings.markerHint}
                initialValue={draft.markerFile}
                placeholder="review-gate/lock"
                disabled={busy}
                error={errors.markerFile ?? null}
                onChangeText={change("markerFile")}
              />
            </>
          )}
          <SettingsRow label={copy.settings.commandThatRuns}>
            <Text selectable style={preview ? text.mono : text.secondary}>
              {preview ?? copy.settings.fixToPreview}
            </Text>
          </SettingsRow>
        </SettingsCard>
        {unknown ? (
          <View style={{ flexDirection: "row", gap: 6, paddingHorizontal: 4, paddingTop: 6 }}>
            <Text style={[text.secondary, { color: theme.colors.statusWarning, flex: 1 }]}>{copy.settings.unknownProfile(unknown)}</Text>
          </View>
        ) : null}
      </SettingsSection>

      <SettingsSection title={copy.settings.environment}>
        <SettingsCard>
          <SettingsInput
            label={copy.settings.extraPath}
            hint={copy.settings.extraPathHint}
            initialValue={draft.extraPath}
            placeholder="/Users/you/.local/share/mise/shims"
            disabled={busy}
            error={errors.extraPath ?? null}
            onChangeText={change("extraPath")}
          />
        </SettingsCard>
      </SettingsSection>

      {saveError ? (
        <View style={{ gap: 6 }}>
          <ErrorLine message={saveError} />
          <Button label={copy.settings.reload} icon="RefreshCw" onPress={() => void settings.reload()} />
        </View>
      ) : null}
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button label={copy.settings.cancel} onPress={close} disabled={busy} />
        <Button label={copy.settings.save} busyLabel={copy.settings.saving} variant="primary" busy={saving} disabled={busy} onPress={() => void save()} />
      </View>
      {editing ? (
        <Button label={copy.settings.remove} variant="danger" disabled={busy} onPress={() => setRemoving(true)} />
      ) : null}
      <Modal title={copy.settings.removeTitle(label)} open={removing} onOpenChange={(next) => (next || saveGuard.saving ? undefined : setRemoving(false))}>
        <Modal.Content>
          <Text style={text.body}>{copy.settings.removeBody}</Text>
          <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
            <Button label={copy.settings.cancel} onPress={saveGuard.guard(() => setRemoving(false))} disabled={busy} />
            <Button label={copy.settings.removeConfirm} variant="danger" busy={saving} disabled={busy} onPress={() => void remove()} />
          </View>
        </Modal.Content>
      </Modal>
    </View>
  );
}
