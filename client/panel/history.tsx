import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PanelRun } from "../../shared/panel";
import { copy } from "../copy";
import { useAgentTitle } from "../hooks";
import { type FocusRequest, historyFocusTarget, historyLine } from "../run-view";
import { Card, CardRow, CardTitle, StatusIcon, TextButton, toneColor, useText, useUi } from "../ui-kit";
import { type RunContext, RunBody } from "./run-card";

const PAGE = 10;

type MaybeRunId = string | null;

/** Older runs of this workspace's checkout, newest first, ten at a time; one expands in place. */
export function HistoryCard({
  runs,
  context,
  focus,
  sentFor,
}: {
  runs: readonly PanelRun[];
  context: Omit<RunContext, "sent">;
  focus?: FocusRequest;
  sentFor(runId: string): RunContext["sent"];
}) {
  const [shown, setShown] = useState(PAGE);
  const [expanded, setExpanded] = useState<MaybeRunId>(null);
  // Each focus request expands its run once, so a poll does not undo the person collapsing it.
  const handledFocus = useRef(0);

  useEffect(() => {
    const target = historyFocusTarget(focus, handledFocus.current, runs);
    if (!target) return;
    handledFocus.current = focus?.seq ?? handledFocus.current;
    setExpanded(target.runId);
    setShown((current) => Math.max(current, Math.ceil((target.index + 1) / PAGE) * PAGE));
  }, [focus, runs]);

  if (runs.length === 0) return null;
  return (
    <Card>
      <CardTitle icon="History" title={copy.historyTitle} />
      {runs.slice(0, shown).map((run) => (
        <HistoryRow
          key={run.id}
          run={run}
          context={{ ...context, sent: sentFor(run.id) }}
          expanded={expanded === run.id}
          onToggle={() => setExpanded((current) => (current === run.id ? null : run.id))}
        />
      ))}
      {runs.length > PAGE ? (
        <CardRow>
          <TextButton
            label={shown < runs.length ? copy.showOlder(Math.min(PAGE, runs.length - shown)) : copy.showFewer}
            icon={shown < runs.length ? "ChevronDown" : "ChevronUp"}
            onPress={() => setShown(shown < runs.length ? shown + PAGE : PAGE)}
          />
        </CardRow>
      ) : null}
    </Card>
  );
}

function HistoryRow({
  run,
  context,
  expanded,
  onToggle,
}: {
  run: PanelRun;
  context: RunContext;
  expanded: boolean;
  onToggle(): void;
}) {
  const text = useText();
  const { theme } = useUi();
  const title = useAgentTitle(run.startingAgentId);
  const line = historyLine(run, context.now, title);
  return (
    <View>
      <CardRow>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${line.title}, ${line.meta.map((part) => part.text).join(", ")}`}
          accessibilityState={{ expanded }}
          onPress={onToggle}
          style={{ gap: 2 }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <StatusIcon status={line.status} size={12} />
            <Text style={[text.body, { flex: 1 }]}>{line.title}</Text>
            <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
              <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
            </View>
          </View>
          <Text style={[text.secondary, { marginLeft: 20 }]}>
            {line.meta.map((part, index) => (
              <Text key={index} style={part.tone ? { color: toneColor(theme, part.tone) } : undefined}>
                {index > 0 ? " · " : ""}
                {part.text}
              </Text>
            ))}
          </Text>
        </Pressable>
      </CardRow>
      {expanded ? <RunBody run={run} context={context} /> : null}
    </View>
  );
}
