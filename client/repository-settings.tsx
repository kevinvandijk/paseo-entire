import {
  type PluginSurfaceProps,
  type SettingsState,
  useRpc,
  useSettings,
} from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useMemo, useRef, useState } from "react";
import { Text } from "react-native";
import { resolveRepoRpc } from "../shared/rpc";
import { type ReviewMode, entireSettings, repoSettingsSchema } from "../shared/settings";
import {
  type RepoDraft,
  type RepoDraftField,
  describeReviewCommand,
  draftFromRepo,
  repoFromDraft,
} from "./repo-draft";

// A minimal editor for per-repository settings. The full settings UI follows the design spec.

type SettingsSchema = typeof entireSettings.schema;
type ReadySettings = Extract<SettingsState<SettingsSchema>, { status: "ready" }>;
type Theme = PluginSurfaceProps["theme"];
// Named so generic arguments stay capitalized and the DOM audit (`<[a-z]+[ >]`) stays clean.
type MaybeString = string | null;

const MODE_OPTIONS: readonly { label: string; value: ReviewMode }[] = [
  { label: "Entire profile", value: "profile" },
  { label: "Custom command", value: "command" },
];

function useTextStyles(theme: Theme) {
  return useMemo(
    () => ({
      body: { color: theme.colors.foreground },
      muted: { color: theme.colors.foregroundMuted },
      error: { color: theme.colors.statusDanger },
    }),
    [theme],
  );
}

function RepoEditor({
  repoKey,
  settings,
  theme,
  onClose,
}: {
  repoKey: string;
  settings: ReadySettings;
  theme: Theme;
  onClose(): void;
}) {
  const styles = useTextStyles(theme);
  // Keep the revision the draft started from, so a save never overwrites newer changes.
  const [base] = useState(() => ({ values: settings.values, revision: settings.revision }));
  const [draft, setDraft] = useState<RepoDraft>(() => {
    const repo = base.values.repos[repoKey];
    return repo ? draftFromRepo(repo) : draftFromRepo(repoSettingsSchema.parse({}));
  });
  const [errors, setErrors] = useState<Partial<Record<RepoDraftField, string>>>({});
  const [confirmingRemoval, setConfirmingRemoval] = useState(false);

  const change = useCallback(
    (field: RepoDraftField) => (value: string) =>
      setDraft((current) => ({ ...current, [field]: value })),
    [],
  );

  const save = useCallback(async () => {
    const result = repoFromDraft(draft);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setErrors({});
    const values = { ...base.values, repos: { ...base.values.repos, [repoKey]: result.repo } };
    if (await settings.save(values, base.revision)) onClose();
  }, [draft, base, repoKey, settings, onClose]);

  const remove = useCallback(async () => {
    if (!confirmingRemoval) {
      setConfirmingRemoval(true);
      return;
    }
    const repos = { ...settings.values.repos };
    delete repos[repoKey];
    if (await settings.save({ ...settings.values, repos }, settings.revision)) onClose();
  }, [confirmingRemoval, settings, repoKey, onClose]);

  const preview = useMemo(() => {
    const result = repoFromDraft(draft);
    return result.ok ? describeReviewCommand(result.repo) : null;
  }, [draft]);

  return (
    <SettingsSection title={repoKey}>
      <SettingsCard>
        <SettingsSelect
          label="Review with"
          value={draft.mode}
          options={MODE_OPTIONS}
          disabled={settings.saving}
          error={errors.mode}
          onValueChange={(mode) => setDraft((current) => ({ ...current, mode }))}
        />
        {draft.mode === "profile" ? (
          // Keyed per field: an input only reads initialValue when it mounts.
          <SettingsInput
            key="profile"
            label="Profile"
            hint="Runs entire review with this profile. Leave empty for Entire's default reviewers."
            initialValue={draft.profile}
            placeholder="default"
            disabled={settings.saving}
            error={errors.profile}
            onChangeText={change("profile")}
          />
        ) : (
          <SettingsInput
            key="command"
            label="Command"
            hint="Runs in the workspace directory without a shell. Quote arguments that contain spaces."
            initialValue={draft.command}
            placeholder="scripts/review-gate run"
            disabled={settings.saving}
            error={errors.command}
            onChangeText={change("command")}
          />
        )}
        <SettingsInput
          label="Status command"
          hint="Optional. Prints the gate's status as JSON."
          initialValue={draft.statusCommand}
          disabled={settings.saving}
          error={errors.statusCommand}
          onChangeText={change("statusCommand")}
        />
        <SettingsInput
          label="Round running marker"
          hint="Optional. A file, relative to the workspace's git directory, that exists while a round runs."
          initialValue={draft.markerFile}
          disabled={settings.saving}
          error={errors.markerFile}
          onChangeText={change("markerFile")}
        />
        <SettingsInput
          label="Extra PATH entries"
          hint="Optional. Absolute directories, separated by colons, put in front of PATH."
          initialValue={draft.extraPath}
          placeholder="/opt/homebrew/bin:/Users/me/.bun/bin"
          disabled={settings.saving}
          error={errors.extraPath}
          onChangeText={change("extraPath")}
        />
        <SettingsRow label="Runs">
          <Text style={preview ? styles.body : styles.muted} selectable>
            {preview ?? "Fix the errors above to see the command."}
          </Text>
        </SettingsRow>
        <SettingsAction
          label="Save changes"
          actionLabel="Save"
          disabled={settings.saving}
          error={settings.saveError}
          onPress={() => void save()}
        />
        <SettingsAction label="Discard changes" actionLabel="Discard" onPress={onClose} />
        <SettingsAction
          label={confirmingRemoval ? "Remove this repository's settings?" : "Remove repository"}
          actionLabel={confirmingRemoval ? "Confirm removal" : "Remove"}
          disabled={settings.saving}
          onPress={() => void remove()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function AddRepository({
  settings,
  onAdded,
}: {
  settings: ReadySettings;
  onAdded(repoKey: string): void;
}) {
  const resolveRepo = useRpc(resolveRepoRpc);
  const input = useRef<SettingsInputHandle>(null);
  const [path, setPath] = useState("");
  const [error, setError] = useState<MaybeString>(null);
  const [busy, setBusy] = useState(false);

  const add = useCallback(async () => {
    const trimmed = path.trim();
    if (!trimmed.startsWith("/")) {
      setError("Enter the absolute path of a checkout or worktree.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await resolveRepo({ path: trimmed });
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      const key = result.repo.key;
      if (!Object.prototype.hasOwnProperty.call(settings.values.repos, key)) {
        const repos = { ...settings.values.repos, [key]: repoSettingsSchema.parse({}) };
        if (!(await settings.save({ ...settings.values, repos }, settings.revision))) return;
      }
      input.current?.replaceText("");
      setPath("");
      onAdded(key);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  }, [path, resolveRepo, settings, onAdded]);

  return (
    <SettingsSection title="Add a repository">
      <SettingsCard>
        <SettingsInput
          ref={input}
          label="Checkout path"
          hint="Any checkout or worktree of the repository. All its worktrees share these settings."
          placeholder="/Users/me/dev/api"
          disabled={busy || settings.saving}
          error={error ?? settings.saveError}
          onChangeText={setPath}
        />
        <SettingsAction
          label="Add repository"
          actionLabel={busy ? "Adding…" : "Add"}
          disabled={busy || settings.saving}
          onPress={() => void add()}
        />
      </SettingsCard>
    </SettingsSection>
  );
}

function Repositories({ settings, theme }: { settings: ReadySettings; theme: Theme }) {
  const styles = useTextStyles(theme);
  const [editing, setEditing] = useState<MaybeString>(null);
  const keys = useMemo(() => Object.keys(settings.values.repos).sort(), [settings.values.repos]);
  const closeEditor = useCallback(() => setEditing(null), []);

  return (
    <>
      <SettingsSection title="Repositories">
        {keys.length === 0 ? (
          <Text style={styles.muted}>No repositories configured yet. Add one below.</Text>
        ) : (
          <SettingsCard>
            {keys.map((key) => {
              const repo = settings.values.repos[key];
              return (
                <SettingsAction
                  key={key}
                  label={key}
                  hint={repo ? describeReviewCommand(repo) : undefined}
                  actionLabel={editing === key ? "Close" : "Edit"}
                  onPress={() => setEditing((current) => (current === key ? null : key))}
                />
              );
            })}
          </SettingsCard>
        )}
      </SettingsSection>
      {editing !== null && settings.values.repos[editing] ? (
        <RepoEditor
          key={editing}
          repoKey={editing}
          settings={settings}
          theme={theme}
          onClose={closeEditor}
        />
      ) : null}
      <AddRepository settings={settings} onAdded={setEditing} />
    </>
  );
}

export function RepositorySettings({ theme }: PluginSurfaceProps) {
  const settings = useSettings(entireSettings);
  const styles = useTextStyles(theme);

  if (settings.status === "loading") return <Text style={styles.muted}>Loading settings…</Text>;
  if (settings.status !== "ready") {
    return (
      <SettingsSection title="Repositories">
        <Text style={styles.error}>{settings.error}</Text>
        <SettingsCard>
          <SettingsAction label="Try again" actionLabel="Reload" onPress={() => void settings.reload()} />
          {settings.status === "invalid" ? (
            <SettingsAction
              label="Replace the stored settings with defaults"
              actionLabel="Reset"
              onPress={() => void settings.reset()}
            />
          ) : null}
        </SettingsCard>
      </SettingsSection>
    );
  }
  return <Repositories settings={settings} theme={theme} />;
}
