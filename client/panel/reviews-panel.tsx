import { type PluginWorkspacePanelProps, useRpc, useWorkspace } from "@getpaseo/plugin/client";
import { Loading, ScrollView } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Text, View } from "react-native";
import type { PanelState } from "../../shared/panel";
import { gateStatusRpc, runChecksRpc } from "../../shared/rpc";
import { copy } from "../copy";
import { QUERY_ROOT, useNow, usePanelState } from "../hooks";
import { settingsChanged, settingsQueryKey } from "../query-keys";
import { settleRpc } from "../rpc-outcome";
import { type FocusRequest, type RefreshFailure, activeRefreshFailure, isActiveRun, splitRuns } from "../run-view";
import { RUN_START_BOOST_MS, lastRunStart, noteRunStarted, openRepoSettings, pendingRunFocus, subscribeRunFocus, subscribeRunStarts } from "../store";
import { Button, ErrorLine, IconButton, UiProvider, useText, useUi, widthClass } from "../ui-kit";
import { GateCard } from "./gate-card";
import { HistoryCard } from "./history";
import { RunCard, type RunContext } from "./run-card";
import { NotGitNotice, SetupCallToAction, SetupStatus } from "./setup";
import { StartArea } from "./start-area";

type MaybeRunId = string | undefined;
type MaybeFailure = RefreshFailure | undefined;

/** The "Entire Reviews" workspace panel. */
export function ReviewsPanel(props: PluginWorkspacePanelProps) {
  const { theme, layout } = props;
  const [width, setWidth] = useState(320);
  const ui = useMemo(() => ({ theme, compact: layout.compact, width: widthClass(width) }), [theme, layout.compact, width]);
  return (
    <UiProvider value={ui}>
      <View style={{ flex: 1, backgroundColor: theme.colors.surface0 }} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
        <PanelBody {...props} />
      </View>
    </UiProvider>
  );
}

function PanelBody({ workspaceId, revision, navigation }: PluginWorkspacePanelProps) {
  const text = useText();
  const { width } = useUi();
  const queryClient = useQueryClient();
  const workspace = useWorkspace(workspaceId, (snapshot) => ({
    name: snapshot.projectDisplayName,
    directory: snapshot.directory,
    kind: snapshot.projectKind,
  }));
  // After a review starts (here, or from an agent's slash command or the Command Center), the
  // panel refetches at once and polls at the active rate for a short while.
  const [boostUntil, setBoostUntil] = useState(0);
  const panel = usePanelState(workspaceId, boostUntil);
  const state: PanelState | undefined = panel.data;
  const repo = state?.repo;
  const configured = repo?.status === "configured";
  const { card, history } = useMemo(() => splitRuns(state?.runs ?? []), [state?.runs]);
  const active = card !== undefined && isActiveRun(card);
  const now = useNow(active || (state?.runs.length ?? 0) > 0, active ? 1_000 : 15_000);

  const refetchPanel = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: [QUERY_ROOT, "panel", workspaceId] });
  }, [queryClient, workspaceId]);

  // From 0, so a panel that mounts right after a start (one the start opened) still boosts.
  const handledStart = useRef(0);
  useEffect(() => {
    const observe = () => {
      const startedAt = lastRunStart(workspaceId);
      if (startedAt === undefined || startedAt <= handledStart.current) return;
      handledStart.current = startedAt;
      setBoostUntil(startedAt + RUN_START_BOOST_MS);
      refetchPanel();
    };
    observe();
    return subscribeRunStarts(observe);
  }, [workspaceId, refetchPanel]);
  // When the boost ends, the next poll interval goes back to the idle rate.
  useEffect(() => {
    if (boostUntil <= Date.now()) return undefined;
    const timer = setTimeout(() => setBoostUntil(0), boostUntil - Date.now());
    return () => clearTimeout(timer);
  }, [boostUntil]);

  // "Open in panel": the run to show arrives through the client store.
  const [focus, setFocus] = useState<FocusRequest | undefined>(undefined);
  const handledFocus = useRef(0);
  useEffect(() => {
    const observe = () => {
      const request = pendingRunFocus(workspaceId, handledFocus.current);
      if (!request) return;
      handledFocus.current = request.seq;
      setFocus({ runId: request.runId, seq: request.seq });
    };
    observe();
    return subscribeRunFocus(observe);
  }, [workspaceId, revision]);
  useEffect(() => {
    if (revision > 0) refetchPanel();
  }, [revision, refetchPanel]);

  // Checks: on mount (the daemon caches them for 60 s), after settings changes and on demand.
  const runChecks = useRpc(runChecksRpc);
  const [checksRefreshing, setChecksRefreshing] = useState(false);
  const checksKey = settingsQueryKey("checks", workspaceId, repo?.signature);
  const checksSignature = useRef<MaybeRunId>(undefined);
  const checks = useQuery({
    queryKey: checksKey,
    queryFn: async () => {
      const refresh = settingsChanged(checksSignature.current, repo?.signature);
      checksSignature.current = repo?.signature;
      const result = await runChecks({ workspaceId, ...(refresh ? { refresh } : {}) });
      if (!result.ok) throw new Error(result.error.message);
      return result;
    },
    enabled: configured,
    staleTime: 60_000,
  });
  // A failed "Check again" keeps the last result and says why under the setup line, until newer
  // checks arrive or the settings change.
  const [checksRefreshFailure, setChecksRefreshFailure] = useState<MaybeFailure>(undefined);
  const refreshChecks = async () => {
    setChecksRefreshing(true);
    setChecksRefreshFailure(undefined);
    try {
      const outcome = await settleRpc(() => runChecks({ workspaceId, refresh: true }));
      if (outcome.ok) queryClient.setQueryData(checksKey, outcome.value);
      else {
        const dataUpdatedAt = queryClient.getQueryState(checksKey)?.dataUpdatedAt ?? 0;
        setChecksRefreshFailure({ message: outcome.message, dataUpdatedAt, ...(repo?.signature ? { signature: repo.signature } : {}) });
      }
    } finally {
      setChecksRefreshing(false);
    }
  };

  // Gate status: on mount (cached 60 s), after every run, and on demand.
  const gateStatus = useRpc(gateStatusRpc);
  const [gateRefreshing, setGateRefreshing] = useState(false);
  const gateKey = settingsQueryKey("gate", workspaceId, repo?.signature);
  const gateSignature = useRef<MaybeRunId>(undefined);
  const gate = useQuery({
    queryKey: gateKey,
    queryFn: async () => {
      const refresh = settingsChanged(gateSignature.current, repo?.signature);
      gateSignature.current = repo?.signature;
      const result = await gateStatus({ workspaceId, ...(refresh ? { refresh } : {}) });
      if (!result.ok) throw new Error(result.error.message);
      return result.gate;
    },
    enabled: configured && repo?.hasStatusCommand === true,
    staleTime: 60_000,
  });
  const [gateRefreshFailure, setGateRefreshFailure] = useState<MaybeFailure>(undefined);
  const refreshGate = async () => {
    setGateRefreshing(true);
    setGateRefreshFailure(undefined);
    try {
      const outcome = await settleRpc(() => gateStatus({ workspaceId, refresh: true }));
      if (outcome.ok) queryClient.setQueryData(gateKey, outcome.value.gate);
      else {
        const dataUpdatedAt = queryClient.getQueryState(gateKey)?.dataUpdatedAt ?? 0;
        setGateRefreshFailure({ message: outcome.message, dataUpdatedAt, ...(repo?.signature ? { signature: repo.signature } : {}) });
      }
    } finally {
      setGateRefreshing(false);
    }
  };
  const lastActive = useRef<MaybeRunId>(undefined);
  useEffect(() => {
    // A run ended: its status command has run, so fetch the gate status again.
    if (lastActive.current && !active) void queryClient.invalidateQueries({ queryKey: gateKey });
    lastActive.current = active ? card?.id : undefined;
  }, [active, card?.id]);

  const runContext: Omit<RunContext, "sent"> = {
    repo: repo ?? { status: "unconfigured", label: "", hasStatusCommand: false, takesExtraPrompt: false },
    now,
    onChanged: refetchPanel,
    ...(navigation?.openAgent ? { openAgent: (agentId: string) => navigation.openAgent({ agentId }) } : {}),
  };
  const sentFor = (runId: string) => state?.sent[runId] ?? [];
  const historyFocus = focus && focus.runId !== card?.id ? focus : undefined;
  const errorText = (error: unknown) => (error instanceof Error ? error.message : error ? String(error) : undefined);
  const current = (dataUpdatedAt: number) => ({ dataUpdatedAt, ...(repo?.signature ? { signature: repo.signature } : {}) });
  const checksError =
    activeRefreshFailure(checksRefreshFailure, current(checks.dataUpdatedAt)) ?? (checks.isError ? errorText(checks.error) : undefined);
  const gateError =
    activeRefreshFailure(gateRefreshFailure, current(gate.dataUpdatedAt)) ?? (gate.isError ? errorText(gate.error) : undefined);

  const subtitle = repo
    ? [repo.label, repo.status === "configured" ? (repo.mode === "command" ? copy.customMode : copy.profileMode(repo.profile)) : undefined]
        .filter(Boolean)
        .join(" · ")
    : (workspace?.name ?? "");
  const blocked = checks.data?.checks.some((item) => item.level === "blocker") ?? false;

  return (
    <ScrollView
      contentContainerStyle={{
        padding: 12,
        gap: 12,
        width: "100%",
        maxWidth: width === "wide" ? 760 : undefined,
        alignSelf: "center",
      }}
    >
      <View style={{ gap: 2 }}>
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text accessibilityRole="header" style={[text.panelTitle, { flex: 1 }]}>
            {copy.panelTitle}
          </Text>
          <IconButton icon="Settings" accessibilityLabel={copy.openSettings} onPress={() => openRepoSettings()} />
        </View>
        {subtitle ? <Text style={text.secondary}>{subtitle}</Text> : null}
      </View>

      {panel.isLoading || workspace === null ? (
        <Loading />
      ) : panel.isError && !state ? (
        <View style={{ gap: 8 }}>
          <ErrorLine message={copy.loadFailed(panel.error instanceof Error ? panel.error.message : String(panel.error))} />
          <Button label={copy.tryAgain} accessibilityLabel={copy.tryAgainReviews} icon="RefreshCw" onPress={() => void panel.refetch()} />
        </View>
      ) : state && repo ? (
        <>
          {panel.isError ? <Text style={text.warning}>{copy.lostContact}</Text> : null}
          {repo.status === "not-git" ? <NotGitNotice /> : null}
          {repo.status === "unconfigured" ? <SetupCallToAction directory={repo.checkout ?? workspace.directory} /> : null}
          {configured && !active ? (
            <>
              <SetupStatus
                {...(checks.data ? { data: checks.data } : {})}
                {...(checksError ? { error: checksError } : {})}
                now={now}
                refreshing={checksRefreshing || checks.isFetching}
                onRefresh={() => void refreshChecks()}
              />
              <StartArea
                workspaceId={workspaceId}
                takesExtraPrompt={repo.takesExtraPrompt}
                blocked={blocked}
                checking={checks.isLoading}
                hasRuns={state.runs.length > 0}
                onStarted={() => noteRunStarted(workspaceId)}
              />
            </>
          ) : null}
          {/* While a run is active its card comes first: the gate status only updates when it ends. */}
          {active && card ? <RunCard run={card} context={{ ...runContext, sent: sentFor(card.id) }} /> : null}
          {configured && repo.hasStatusCommand ? (
            <GateCard
              gate={gate.data}
              loading={gate.isLoading}
              refreshing={gateRefreshing || gate.isFetching}
              {...(gateError ? { error: gateError } : {})}
              statusCommand={repo.statusCommand ?? ""}
              duringRun={active}
              now={now}
              onRefresh={() => void refreshGate()}
            />
          ) : null}
          {!active && card ? <RunCard run={card} context={{ ...runContext, sent: sentFor(card.id) }} /> : null}
          <HistoryCard runs={history} context={runContext} sentFor={sentFor} {...(historyFocus ? { focus: historyFocus } : {})} />
        </>
      ) : null}
    </ScrollView>
  );
}
