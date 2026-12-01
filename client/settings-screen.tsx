import { settingsRpc } from "@getpaseo/plugin";
import { type PluginSurfaceProps, type SettingsState, useRpc, useSettings } from "@getpaseo/plugin/client";
import {
  ExternalLink,
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
} from "./repo-draft";
import { createSaveGuard } from "./save-guard";
import {
  type FormBase,
  type FormErrors,
  type FormTarget,
  type InspectOutcome,
  reloadBase,
  saveSettingsDocument,
  submitRepoForm,
} from "./settings-form";
import { subscribeSetup, takeSetup } from "./store";
import { Button, Dialog, ErrorLine, MONOSPACE, TextButton, UiProvider, useText, useUi } from "./ui-kit";
import { ENTIRE_DOCS_URL } from "./panel/setup";

type SettingsSchema = typeof entireSettings.schema;
type ReadySettings = Extract<SettingsState<SettingsSchema>, { status: "ready" }>;
type MaybeTarget = FormTarget | null;
type MaybeInspection = RepoInspection | null;
type MaybeBase = FormBase | null;
type MaybeError = string | null;

/** Paseo's own RPCs for this settings document; `read` returns values and revision together. */
const SETTINGS_RPC = settingsRpc(entireSettings.id);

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
  // The last ready values: an open form stays mounted, draft and all, while the settings reload.
  const lastReady = useRef<MaybeBase>(null);
  if (settings.status === "ready") lastReady.current = { values: settings.values, revision: settings.revision };

  // "Set up this repository" from the panel hands its folder over through the client store.
  useEffect(() => {
    const take = () => {
      const directory = takeSetup();
      if (directory) setTarget({ kind: "add", path: directory });
    };
    take();
    return subscribeSetup(take);
  }, []);

  if (target && lastReady.current) {
    return (
      <RepoForm
        key={target.kind === "add" ? `add:${target.path}` : `edit:${target.key}`}
        target={target}
        ready={lastReady.current}
        settings={settings}
        onClose={() => setTarget(null)}
        onEdit={(key) => setTarget({ kind: "edit", key })}
      />
    );
  }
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
  return <RepoList settings={settings} onAdd={() => setTarget({ kind: "add", path: "" })} onEdit={(key) => setTarget({ kind: "edit", key })} />;
}

function repoLabelFor(values: FormBase["values"], key: string): string {
  return values.repos[key]?.label || key.split("/").filter(Boolean).at(-1) || key;
}

function RepoList({ settings, onAdd, onEdit }: { settings: ReadySettings; onAdd(): void; onEdit(key: string): void }) {
  const text = useText();
  const keys = useMemo(
    () => Object.keys(settings.values.repos).sort((a, b) => repoLabelFor(settings.values, a).localeCompare(repoLabelFor(settings.values, b))),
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
                label={repoLabelFor(settings.values, key)}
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
            <View key={note} style={{ flexDirection: "row", gap: 6 }}>
              <Text style={text.secondary}>•</Text>
              <Text style={[text.secondary, { flex: 1 }]}>{note}</Text>
            </View>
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
  ready,
  settings,
  onClose,
  onEdit,
}: {
  target: FormTarget;
  /** The latest ready settings values and revision. */
  ready: FormBase;
  settings: SettingsState<SettingsSchema>;
  onClose(): void;
  onEdit(key: string): void;
}) {
  const text = useText();
  const { theme } = useUi();
  const toast = useToast();
  const inspect = useRpc(inspectRepoRpc);
  // The values and revision the draft saves against: those the form opened with, then exactly
  // the snapshot a Reload read. Later changes never become the base, so they cause a conflict.
  const [base, setBase] = useState<FormBase>(() => ready);
  const readSettings = useRpc(SETTINGS_RPC.read);
  const [reloadError, setReloadError] = useState<MaybeError>(null);
  const editing = target.kind === "edit";
  const [path, setPath] = useState(target.kind === "add" ? target.path : target.key);
  const [draft, setDraft] = useState<RepoDraft>(() => {
    const existing = editing ? base.values.repos[target.key] : undefined;
    return draftFromRepo(existing ?? repoSettingsSchema.parse({}));
  });
  const [errors, setErrors] = useState<FormErrors>({});
  const [inspection, setInspection] = useState<MaybeInspection>(null);
  const [saving, setSaving] = useState(false);
  // Closing or discarding waits for a pending save (inspection included), so it cannot persist
  // a discarded draft.
  const [saveGuard] = useState(() => createSaveGuard(setSaving));
  const busy = saving || settings.saving;
  const close = saveGuard.guard(onClose);
  const [removing, setRemoving] = useState(false);
  // The error itself is read live from the settings state, which the save just updated.
  const [saveFailed, setSaveFailed] = useState(false);
  // A document the save checks rejected before sending it, with the field named.
  const [notSaved, setNotSaved] = useState<MaybeError>(null);
  const saveError = notSaved ?? (saveFailed ? (settings.saveError ?? copy.settings.saveFailed) : reloadError);

  const inspectPath = useCallback(
    async (value: string): Promise<InspectOutcome> => {
      const trimmed = value.trim();
      if (!trimmed.startsWith("/")) return { error: FORM_ERRORS.pathAbsolute };
      try {
        const result = await inspect({ path: trimmed });
        return result.ok ? { inspection: result.inspection } : { error: pathErrorMessage(result.error.code, result.error.message) };
      } catch (failure) {
        return { error: failure instanceof Error ? failure.message : String(failure) };
      }
    },
    [inspect],
  );

  const showInspection = useCallback((outcome: InspectOutcome) => {
    if ("inspection" in outcome) {
      setInspection(outcome.inspection);
      setErrors(({ path: _path, ...rest }) => rest);
    } else {
      const message = outcome.error;
      setInspection(null);
      setErrors((current) => ({ ...current, path: message }));
    }
  }, []);

  // SettingsInput has no blur event: inspect once typing pauses (and on Save).
  useEffect(() => {
    if (!path.trim()) {
      setInspection(null);
      return undefined;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      void inspectPath(path).then((outcome) => {
        if (!cancelled) showInspection(outcome);
      });
    }, 600);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [path, inspectPath, showInspection]);

  // A prefilled folder that is already set up opens that repository's form instead.
  useEffect(() => {
    if (!editing && inspection && repoSettingsFor(base.values, inspection.repo.key) && target.kind === "add" && target.path) {
      onEdit(inspection.repo.key);
    }
  }, [editing, inspection, base.values, target, onEdit]);

  const change = useCallback((field: RepoDraftField) => (value: string) => setDraft((current) => ({ ...current, [field]: value })), []);

  const save = async () => {
    if (saveGuard.saving) return;
    setSaveFailed(false);
    setNotSaved(null);
    setReloadError(null);
    const outcome = await saveGuard.run(() =>
      submitRepoForm({ target, draft, path, base, inspection, inspect: inspectPath, save: settings.save }),
    );
    if (outcome.inspection) showInspection({ inspection: outcome.inspection });
    if (outcome.kind === "invalid") {
      setErrors(outcome.errors);
      setNotSaved(outcome.message ?? null);
      return;
    }
    setErrors({});
    if (outcome.kind === "saved") {
      toast.show(copy.settings.saved, { variant: "success" });
      onClose();
    } else {
      setSaveFailed(true);
    }
  };

  const reload = async () => {
    setSaveFailed(false);
    setNotSaved(null);
    setReloadError(null);
    const reloaded = await reloadBase(() => readSettings({}), (values) => entireSettings.schema.parse(values));
    if ("error" in reloaded) setReloadError(reloaded.error);
    else setBase(reloaded.base);
    // Refreshes what the rest of the screen shows; the draft's base is the snapshot above.
    void settings.reload();
  };

  const remove = async () => {
    if (!editing || saveGuard.saving) return;
    const repos = { ...base.values.repos };
    delete repos[target.key];
    setSaveFailed(false);
    setNotSaved(null);
    const outcome = await saveGuard.run(() => saveSettingsDocument({ ...base.values, repos }, base.revision, settings.save));
    setRemoving(false);
    if (outcome.kind === "saved") onClose();
    else if (outcome.kind === "invalid") setNotSaved(outcome.message);
    else setSaveFailed(true);
  };

  const preview = useMemo(() => {
    const result = repoFromDraft(draft);
    return result.ok ? describeReviewCommand(result.repo) : null;
  }, [draft]);
  const unknown = unknownProfile(draft, inspection?.profiles);
  const label = editing ? repoLabelFor(base.values, target.key) : (inspection?.label ?? "");
  const home = homeOf(path);

  return (
    <View style={{ gap: 16 }}>
      <TextButton
        label={copy.settings.back}
        accessibilityLabel={copy.settings.backLabel}
        icon="ChevronLeft"
        onPress={close}
        disabled={busy}
      />

      <SettingsSection title={copy.settings.repository}>
        <SettingsCard>
          {editing ? (
            <FieldRow label={copy.settings.mainCheckout} hint={copy.settings.mainCheckoutHint}>
              <Text selectable style={text.body}>
                {displayPath(target.key, { ...(homeOf(target.key) ? { home: homeOf(target.key) } : {}) })}
              </Text>
            </FieldRow>
          ) : (
            <FieldRow label={copy.settings.mainCheckout} hint={copy.settings.mainCheckoutHint} error={errors.path}>
              <FieldInput
                label={copy.settings.mainCheckout}
                value={path}
                placeholder="/Users/you/dev/acme/api"
                disabled={busy}
                invalid={Boolean(errors.path)}
                onChangeText={setPath}
              />
            </FieldRow>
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
            <FieldRow key="command" label={copy.settings.command} hint={copy.settings.commandHint} error={errors.command}>
              <FieldInput
                label={copy.settings.command}
                value={draft.command}
                placeholder="scripts/review-gate run"
                mono
                disabled={busy}
                invalid={Boolean(errors.command)}
                onChangeText={change("command")}
              />
            </FieldRow>
          )}
          <FieldRow key="status" label={copy.settings.statusCommand} hint={copy.settings.statusCommandHint} error={errors.statusCommand}>
            <FieldInput
              label={copy.settings.statusCommand}
              value={draft.statusCommand}
              placeholder="scripts/review-gate status"
              mono
              disabled={busy}
              invalid={Boolean(errors.statusCommand)}
              onChangeText={change("statusCommand")}
            />
          </FieldRow>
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
          <FieldRow label={copy.settings.extraPath} hint={copy.settings.extraPathHint} error={errors.extraPath}>
            <FieldInput
              label={copy.settings.extraPath}
              value={draft.extraPath}
              placeholder="/Users/you/.local/share/mise/shims"
              mono
              disabled={busy}
              invalid={Boolean(errors.extraPath)}
              onChangeText={change("extraPath")}
            />
          </FieldRow>
        </SettingsCard>
      </SettingsSection>

      {saveError ? (
        <View style={{ gap: 6 }}>
          <ErrorLine message={saveError} />
          <Button label={copy.settings.reload} icon="RefreshCw" disabled={busy} onPress={() => void reload()} />
        </View>
      ) : null}
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button label={copy.settings.cancel} onPress={close} disabled={busy} />
        <Button label={copy.settings.save} busyLabel={copy.settings.saving} variant="primary" busy={saving} disabled={busy} onPress={() => void save()} />
      </View>
      {editing ? (
        <Button label={copy.settings.remove} variant="danger" disabled={busy} onPress={() => setRemoving(true)} />
      ) : null}
      <Dialog
        title={copy.settings.removeTitle(label)}
        open={removing}
        onOpenChange={(next) => (next || saveGuard.saving ? undefined : setRemoving(false))}
      >
        <Text style={text.body}>{copy.settings.removeBody}</Text>
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label={copy.settings.cancel} onPress={saveGuard.guard(() => setRemoving(false))} disabled={busy} />
          <Button label={copy.settings.removeConfirm} variant="danger" busy={saving} disabled={busy} onPress={() => void remove()} />
        </View>
      </Dialog>
    </View>
  );
}

/**
 * A settings row for a long value: label and hint like Paseo's `SettingsRow`, the field below
 * them across the row's whole width (Paseo's `SettingsInput` keeps its field narrow), then the
 * field's error.
 */
function FieldRow({ label, hint, error, children }: { label: string; hint?: string; error?: string | undefined; children: ReactNode }) {
  const { theme } = useUi();
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 14, gap: 8 }}>
      <View style={{ gap: 2 }}>
        <Text style={{ fontSize: 14, lineHeight: 20, fontWeight: "500", color: theme.colors.foreground }}>{label}</Text>
        {hint ? <Text style={{ fontSize: 12, lineHeight: 17, color: theme.colors.foregroundMuted }}>{hint}</Text> : null}
      </View>
      {children}
      {error ? <ErrorLine message={error} /> : null}
    </View>
  );
}

/** A full-width text field styled like Paseo's settings fields. */
function FieldInput({
  label,
  value,
  placeholder,
  mono = false,
  disabled = false,
  invalid = false,
  onChangeText,
}: {
  label: string;
  value: string;
  placeholder: string;
  mono?: boolean;
  disabled?: boolean;
  invalid?: boolean;
  onChangeText(value: string): void;
}) {
  const { theme } = useUi();
  return (
    <TextInput
      accessibilityLabel={label}
      value={value}
      onChangeText={onChangeText}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      editable={!disabled}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      style={{
        backgroundColor: theme.colors.surface2,
        borderWidth: 1,
        borderColor: invalid ? theme.colors.statusDanger : theme.colors.border,
        borderRadius: 8,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.foreground,
        fontSize: 13,
        lineHeight: 18,
        opacity: disabled ? 0.6 : 1,
        ...(mono ? { fontFamily: MONOSPACE } : {}),
      }}
    />
  );
}
