import { TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { previewFindingsRpc, sendFindingsRpc } from "../shared/rpc";
import { type AgentChoice, type AgentLike, agentChoices, keptSelection, loadWorkspaceAgents } from "./agents";
import { copy } from "./copy";
import { settleRpc } from "./rpc-outcome";
import { type ComposedPreview, composedNote, previewDisplay, previewIsCurrent, previewProblem } from "./send-view";
import { getClient } from "./store";
import { requiredConsent } from "../shared/send-consent";
import { Button, CheckRow, Dialog, ErrorLine, RadioRow, TextButton, useCopy, useText, useUi } from "./ui-kit";

/** The preview shows about ten lines (monospace, 18 px each) until "Show full message". */
export const PREVIEW_MAX_HEIGHT = 10 * 18;
/** Agent statuses that can take a message (everything but closed). */
const OPEN_STATUSES = ["initializing", "idle", "running", "error"] as const;

type MaybeText = string | null;
type AgentList = AgentChoice[] | { error: string } | null;
type MaybePreview = ComposedPreview | null;
type MaybeProblem = { text: string; retryable: boolean } | null;

export function SendFindingsModal({
  open,
  onClose,
  runId,
  workspaceId,
  defaultAgentId,
  onSent,
}: {
  open: boolean;
  onClose(): void;
  runId: string;
  workspaceId: string;
  defaultAgentId?: string;
  onSent?(): void;
}) {
  const text = useText();
  const { theme, compact } = useUi();
  const toast = useToast();
  const doCopy = useCopy();
  const [agents, setAgents] = useState<AgentList>(null);
  const [selected, setSelected] = useState<MaybeText>(null);
  const [note, setNote] = useState("");
  const [preview, setPreview] = useState<MaybePreview>(null);
  // Why the preview could not be composed; cleared when it is composed again (note change, retry).
  const [previewError, setPreviewError] = useState<MaybeProblem>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [showFull, setShowFull] = useState(false);
  // The preview's full height, to know whether the limit hides anything.
  const [previewHeight, setPreviewHeight] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MaybeText>(null);
  // Learned from the daemon since the list loaded: agents that started working, and agents
  // whose provider turned out unable to steer.
  const [busyAgents, setBusyAgents] = useState<ReadonlyArray<AgentChoice["id"]>>([]);
  const [noSteerAgents, setNoSteerAgents] = useState<ReadonlyArray<AgentChoice["id"]>>([]);
  const [confirmed, setConfirmed] = useState(false);

  const [agentsAttempt, setAgentsAttempt] = useState(0);
  const [partial, setPartial] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    const client = getClient();
    let cancelled = false;
    setAgents(null);
    setError(null);
    if (!client) {
      setAgents({ error: copy.send.agentsUnavailable });
      return undefined;
    }
    loadWorkspaceAgents({
      workspaceId,
      ...(defaultAgentId ? { defaultAgentId } : {}),
      fetchPage: async (cursor) => {
        const result = await client.paseo.agents.list({
          page: { limit: 200, ...(cursor ? { cursor } : {}) },
          filter: { statuses: [...OPEN_STATUSES] },
        });
        return { entries: result.entries.map((entry) => ({ agent: entry.agent as unknown as AgentLike })), pageInfo: result.pageInfo };
      },
      fetchAgent: async (agentId) => {
        const snapshot = await client.paseo.agents.ref(agentId).refresh();
        return snapshot ? (snapshot.agent as unknown as AgentLike) : null;
      },
    })
      .then((loaded) => {
        if (cancelled) return;
        const list = agentChoices(loaded.agents, workspaceId, defaultAgentId);
        setPartial(loaded.partial);
        setAgents(list);
        setSelected((current) => keptSelection(current, list));
      })
      .catch((failure) => {
        if (!cancelled) setAgents({ error: failure instanceof Error ? failure.message : String(failure) });
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId, defaultAgentId, agentsAttempt]);

  useEffect(() => {
    if (!open) return undefined;
    const client = getClient();
    let cancelled = false;
    setPreviewError(null);
    if (!client) {
      setPreviewError({ text: copy.send.previewFailed(copy.send.agentsUnavailable), retryable: true });
      return undefined;
    }
    const forNote = composedNote(note);
    const timer = setTimeout(() => {
      void settleRpc(() => client.rpc(previewFindingsRpc, { runId, ...(forNote ? { note: forNote } : {}) })).then((outcome) => {
        if (cancelled) return;
        if (outcome.ok) {
          setPreview({ runId, text: outcome.value.text, note: forNote });
          return;
        }
        // An older preview would not match the note any more.
        setPreview(null);
        setPreviewError(previewProblem(outcome));
      });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, runId, note, previewAttempt]);

  const agentList = Array.isArray(agents) ? agents : undefined;
  const target = useMemo(() => agentList?.find((agent) => agent.id === selected), [agentList, selected]);
  const consent = target
    ? requiredConsent({
        working: target.working || busyAgents.includes(target.id),
        canSteer: target.canSteer && !noSteerAgents.includes(target.id),
      })
    : undefined;
  const interrupting = consent === "interrupt";
  // The preview promises exactly what is sent: Send waits for the one for the current note.
  const previewShown = previewIsCurrent(preview, runId, note, previewError !== null);
  const shown = previewDisplay(preview, runId, note);
  // A run that is gone cannot be sent, so there is nothing to consent to.
  const runGone = previewError !== null && !previewError.retryable;
  const needsConfirmation = consent === "may-interrupt" && !runGone;
  useEffect(() => setConfirmed(false), [selected]);

  const send = async () => {
    const client = getClient();
    if (!client || !target) return;
    setBusy(true);
    setError(null);
    try {
      const result = await client.rpc(sendFindingsRpc, {
        runId,
        agentId: target.id,
        ...(note.trim() ? { note } : {}),
        ...(consent ? { consent } : {}),
      });
      if (!result.ok) {
        // The daemon saw more than the list did: ask for the confirmation it needs.
        if (result.error.code === "agent_busy") setBusyAgents((current) => [...current, target.id]);
        if (result.error.code === "confirmation_required") setNoSteerAgents((current) => [...current, target.id]);
        setError(copy.send.failed(result.error.message));
        return;
      }
      toast.show(copy.send.sent(target.title), { variant: "success" });
      onSent?.();
      onClose();
    } catch (failure) {
      setError(copy.send.failed(failure instanceof Error ? failure.message : String(failure)));
    } finally {
      setBusy(false);
    }
  };

  const overflowing = previewHeight > PREVIEW_MAX_HEIGHT;
  const sendToLabel = copy.send.sendTo(target?.title ?? copy.untitledAgent);
  const footer = (
    <>
      {interrupting && target && !runGone ? <Text style={text.warning}>{copy.send.working(target.title)}</Text> : null}
      {needsConfirmation && target ? (
        <CheckRow checked={confirmed} onPress={() => setConfirmed(!confirmed)} label={copy.send.mayInterrupt(target.title)} />
      ) : null}
      {error ? <ErrorLine message={error} /> : null}
      <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
        <Button label={copy.send.cancel} onPress={onClose} style={compact ? { flex: 1 } : undefined} />
        <Button
          label={interrupting ? copy.send.interruptAndSend : compact ? copy.send.send : sendToLabel}
          accessibilityLabel={interrupting ? copy.send.interruptAndSend : sendToLabel}
          icon="Send"
          variant="primary"
          busy={busy}
          disabled={!target || !previewShown || (needsConfirmation && !confirmed)}
          onPress={() => void send()}
          style={compact ? { flex: 1 } : undefined}
        />
      </View>
    </>
  );
  return (
    <Dialog title={copy.send.title} open={open} onOpenChange={(next) => (next ? undefined : onClose())} footer={footer}>
        <Text style={text.cardTitle}>{copy.send.to}</Text>
        <View accessibilityRole="radiogroup">
          {agents === null ? (
            <Text style={text.secondary}>{copy.send.loadingAgents}</Text>
          ) : !Array.isArray(agents) ? (
            <View style={{ gap: 6 }}>
              <ErrorLine message={copy.send.agentsFailed(agents.error)} />
              <Button
                label={copy.tryAgain}
                accessibilityLabel={copy.send.tryAgainAgents}
                icon="RefreshCw"
                onPress={() => setAgentsAttempt((attempt) => attempt + 1)}
              />
            </View>
          ) : agents.length === 0 ? (
            <Text style={text.secondary}>{partial ? copy.send.partialEmpty : copy.send.noAgents}</Text>
          ) : (
            agents.map((agent) => (
              <RadioRow
                key={agent.id}
                checked={agent.id === selected}
                onPress={() => setSelected(agent.id)}
                title={agent.title}
                detail={agent.detail}
                {...(agent.id === defaultAgentId ? { note: copy.send.startedHere } : {})}
              />
            ))
          )}
        </View>

        {partial && Array.isArray(agents) && agents.length > 0 ? <Text style={text.secondary}>{copy.send.partial}</Text> : null}
        <Text style={text.cardTitle}>{copy.send.note}</Text>
        <TextInput
          accessibilityLabel={copy.send.note}
          value={note}
          onChangeText={setNote}
          placeholder={copy.send.notePlaceholder}
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          numberOfLines={3}
          style={{
            minHeight: 60,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface2,
            borderRadius: 6,
            padding: 8,
            color: theme.colors.foreground,
            fontSize: 13,
            textAlignVertical: "top",
          }}
        />

        <View style={{ flexDirection: "row", alignItems: "center" }}>
          <Text style={[text.cardTitle, { flex: 1 }]}>{copy.send.preview}</Text>
          {previewShown && preview ? <Button label={copy.copy} onPress={() => doCopy(preview.text)} /> : null}
        </View>
        {previewError ? (
          <View style={{ gap: 6 }}>
            {previewError.retryable ? (
              <>
                <ErrorLine message={previewError.text} />
                <Button
                  label={copy.tryAgain}
                  accessibilityLabel={copy.send.tryAgainPreview}
                  icon="RefreshCw"
                  onPress={() => setPreviewAttempt((attempt) => attempt + 1)}
                />
              </>
            ) : (
              <Text style={text.secondary}>{previewError.text}</Text>
            )}
          </View>
        ) : null}
        {previewError ? null : (
          <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 6, padding: 10, gap: 6 }}>
            {/* Limited by height, not lines: long lines wrap at the dialog's width. */}
            <View style={{ maxHeight: showFull ? undefined : PREVIEW_MAX_HEIGHT, overflow: "hidden" }}>
              {/* The previous note's message stays readable but dimmed until the new one arrives. */}
              <Text
                selectable
                style={[text.mono, shown.kind === "stale" ? { opacity: 0.5 } : null]}
                accessibilityState={{ busy: shown.kind !== "current" }}
                onLayout={(event) => setPreviewHeight(event.nativeEvent.layout.height)}
              >
                {shown.text}
              </Text>
            </View>
            {overflowing ? (
              <TextButton label={showFull ? copy.showLess : copy.send.showFull} onPress={() => setShowFull(!showFull)} />
            ) : null}
          </View>
        )}
        {!previewError && shown.kind === "stale" ? (
          <Text style={text.secondary} accessibilityLiveRegion="polite">
            {copy.send.updatingPreview}
          </Text>
        ) : null}
        {previewShown && preview ? <Text style={text.secondary}>{copy.send.characters(preview.text.length)}</Text> : null}
    </Dialog>
  );
}
