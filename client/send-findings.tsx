import { Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { agentDisplayName } from "../shared/review-format";
import { previewFindingsRpc, sendFindingsRpc } from "../shared/rpc";
import { copy } from "./copy";
import { getClient } from "./store";
import { Button, ErrorLine, RadioRow, TextButton, useCopy, useText, useUi } from "./ui-kit";

export interface AgentChoice {
  id: string;
  title: string;
  detail: string;
  working: boolean;
  lastActiveMs: number;
}

interface AgentLike {
  id: string;
  workspaceId?: string;
  title: string | null;
  provider: string;
  model: string | null;
  status: string;
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  pendingPermissions?: readonly unknown[];
  updatedAt: string;
  lastUserMessageAt?: string | null;
}

/**
 * The agents of a workspace that can take a message, the default target first, then by last
 * activity. The default is the agent the review was started from, else the most recent one.
 */
export function agentChoices(agents: readonly AgentLike[], workspaceId: string, defaultAgentId?: string): AgentChoice[] {
  const choices = agents
    .filter((agent) => agent.workspaceId === workspaceId && agent.status !== "closed" && !agent.archivedAt)
    .map((agent): AgentChoice => {
      const needsInput = (agent.pendingPermissions?.length ?? 0) > 0 || agent.attentionReason === "permission";
      const working = agent.status === "running";
      const state = needsInput ? copy.send.status.attention : working ? copy.send.status.running : copy.send.status.idle;
      const lastActive = Date.parse(agent.lastUserMessageAt ?? agent.updatedAt);
      return {
        id: agent.id,
        title: agent.title?.trim() || copy.untitledAgent,
        detail: [agentDisplayName(agent.provider), agent.model, state].filter(Boolean).join(" · "),
        working,
        lastActiveMs: Number.isFinite(lastActive) ? lastActive : 0,
      };
    });
  return choices.sort((a, b) => {
    if (a.id === defaultAgentId) return -1;
    if (b.id === defaultAgentId) return 1;
    return b.lastActiveMs - a.lastActiveMs;
  });
}

const PREVIEW_LINES = 20;

type MaybeText = string | null;
type AgentList = AgentChoice[] | null;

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
  const [preview, setPreview] = useState<MaybeText>(null);
  const [showFull, setShowFull] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MaybeText>(null);
  const [busyAgents, setBusyAgents] = useState<ReadonlyArray<AgentChoice["id"]>>([]);

  useEffect(() => {
    if (!open) return undefined;
    const client = getClient();
    let cancelled = false;
    setAgents(null);
    setError(null);
    client?.paseo.agents
      .list({ page: { limit: 200 } })
      .then((result) => {
        if (cancelled) return;
        const list = agentChoices(
          result.entries.map((entry) => entry.agent as unknown as AgentLike),
          workspaceId,
          defaultAgentId,
        );
        setAgents(list);
        setSelected((current) => current ?? list[0]?.id ?? null);
      })
      .catch(() => {
        if (!cancelled) setAgents([]);
      });
    return () => {
      cancelled = true;
    };
  }, [open, workspaceId, defaultAgentId]);

  useEffect(() => {
    if (!open) return undefined;
    const client = getClient();
    let cancelled = false;
    const timer = setTimeout(() => {
      void client
        ?.rpc(previewFindingsRpc, { runId, ...(note.trim() ? { note } : {}) })
        .then((result) => {
          if (!cancelled) setPreview(result.ok ? result.text : null);
        })
        .catch(() => undefined);
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, runId, note]);

  const target = useMemo(() => agents?.find((agent) => agent.id === selected), [agents, selected]);
  const interrupting = Boolean(target && (target.working || busyAgents.includes(target.id)));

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
        ...(interrupting ? { interrupt: true } : {}),
      });
      if (!result.ok) {
        // It started working since the list loaded: say so, and let the person confirm.
        if (result.error.code === "agent_busy") setBusyAgents((current) => [...current, target.id]);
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

  const lines = preview?.split("\n") ?? [];
  const clamped = !showFull && lines.length > PREVIEW_LINES;
  return (
    <Modal title={copy.send.title} open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
      <Modal.Content>
        <Text style={text.cardTitle}>{copy.send.to}</Text>
        <View accessibilityRole="radiogroup">
          {agents === null ? (
            <Text style={text.secondary}>{copy.send.loadingAgents}</Text>
          ) : agents.length === 0 ? (
            <Text style={text.secondary}>{copy.send.noAgents}</Text>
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
          {preview ? <Button label={copy.copy} onPress={() => doCopy(preview)} /> : null}
        </View>
        <View style={{ backgroundColor: theme.colors.surface1, borderRadius: 6, padding: 10, gap: 6 }}>
          <Text selectable style={text.mono}>
            {preview === null ? copy.send.loadingPreview : clamped ? `${lines.slice(0, PREVIEW_LINES).join("\n")}\n…` : preview}
          </Text>
          {lines.length > PREVIEW_LINES ? (
            <TextButton label={showFull ? copy.showLess : copy.send.showFull} onPress={() => setShowFull(!showFull)} />
          ) : null}
        </View>
        {preview !== null ? <Text style={text.secondary}>{copy.send.characters(preview.length)}</Text> : null}

        {interrupting && target ? <Text style={text.warning}>{copy.send.working(target.title)}</Text> : null}
        {error ? <ErrorLine message={error} /> : null}
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label={copy.send.cancel} onPress={onClose} style={compact ? { flex: 1 } : undefined} />
          <Button
            label={interrupting ? copy.send.interruptAndSend : copy.send.sendTo(target?.title ?? copy.untitledAgent)}
            icon="Send"
            variant="primary"
            busy={busy}
            disabled={!target}
            onPress={() => void send()}
            style={compact ? { flex: 1 } : undefined}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
