import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { TimelineRow } from "../shared/timeline-row";
import { copy } from "./copy";
import { useNow } from "./hooks";
import { SendFindingsModal } from "./send-findings";
import { openReviewsPanel } from "./store";
import { rowReviewerLine, rowSummary } from "./timeline-view";
import { Badge, Button, StatusIcon, UiProvider, toneColor, useText, useUi } from "./ui-kit";

/** The review's row in the starting agent's timeline: one line, expandable to a short summary. */
export function ReviewTimelineRow(props: PluginTimelineItemProps<TimelineRow>) {
  const { theme, layout } = props;
  const ui = useMemo(() => ({ theme, compact: layout.compact, width: "regular" as const }), [theme, layout.compact]);
  return (
    <UiProvider value={ui}>
      <RowBody row={props.item.data} agentId={props.agentId} />
    </UiProvider>
  );
}

function RowBody({ row, agentId }: { row: TimelineRow; agentId: string }) {
  const text = useText();
  const { theme, compact } = useUi();
  const [expanded, setExpanded] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [sending, setSending] = useState(false);
  const live = ["starting", "reviewing", "judging", "finishing", "stopping"].includes(row.phase);
  const now = useNow(live);
  const summary = rowSummary(row, now);

  return (
    <View style={{ marginHorizontal: -13 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${summary.accessibility}. ${expanded ? copy.timeline.hideDetails : copy.timeline.showDetails}`}
        accessibilityState={{ expanded }}
        onPress={() => setExpanded(!expanded)}
        onHoverIn={() => setHovered(true)}
        onHoverOut={() => setHovered(false)}
        hitSlop={compact ? 6 : 0}
        style={{ flexDirection: "row", alignItems: "center", paddingVertical: 4, paddingHorizontal: 8 }}
      >
        <View style={{ width: 22, alignItems: "center" }}>
          {hovered || expanded ? (
            <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
              <Icon name="ChevronRight" size={12} color={theme.colors.foregroundMuted} />
            </View>
          ) : (
            <StatusIcon status={summary.status} size={12} />
          )}
        </View>
        <Text style={{ fontSize: 14, color: theme.colors.foregroundMuted, flexShrink: 1 }} numberOfLines={1}>
          {summary.segments.map((segment, index) => (
            <Text
              key={index}
              style={[
                segment.tone && segment.tone !== "neutral" ? { color: toneColor(theme, segment.tone) } : null,
                segment.tabular ? text.tabular : null,
              ]}
            >
              {index > 0 ? " · " : ""}
              {segment.text}
            </Text>
          ))}
        </Text>
      </Pressable>
      {expanded ? (
        <View
          style={{
            marginHorizontal: 8,
            marginTop: 4,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            borderRadius: 8,
            padding: 12,
            gap: 8,
          }}
        >
          {row.phase === "done" && row.verdict ? (
            <View style={{ gap: 4 }}>
              <Badge label={row.verdict.value} tone={row.verdict.tone === "success" || row.verdict.tone === "danger" || row.verdict.tone === "warning" ? row.verdict.tone : "neutral"} />
              {row.verdict.summary ? <Text style={text.body}>{row.verdict.summary}</Text> : null}
            </View>
          ) : null}
          {row.failure ? <Text style={text.body}>{row.failure}</Text> : null}
          {(row.reviewers ?? []).map((reviewer, index) => {
            const line = rowReviewerLine(reviewer, row.phase, now, row.endedAt, row.startedAt);
            return (
              <View key={`${reviewer.label}-${index}`} style={{ gap: 1 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <StatusIcon status={line.status} size={12} />
                  <Text style={text.body}>{row.phase === "done" ? `${line.label}: ${line.text}` : line.label}</Text>
                </View>
                {row.phase === "done" ? null : <Text style={[text.secondary, text.tabular, { marginLeft: 20 }]}>{line.text}</Text>}
              </View>
            );
          })}
          {row.judge && row.phase !== "done" && row.phase !== "failed" && row.phase !== "stopped" ? (
            <Text style={text.secondary}>
              {row.judge.state === "running" ? copy.timeline.judgeRunning(row.judge.label) : copy.timeline.judgeStarts(row.judge.label)}
            </Text>
          ) : null}
          {(row.problems ?? []).map((problem, index) => (
            <View key={index} style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
              <StatusIcon status={{ kind: "warning", tone: "warning", label: "Problem" }} size={12} />
              <Text style={[text.body, { flex: 1 }]}>{problem}</Text>
            </View>
          ))}
          {(row.problemsCount ?? 0) > (row.problems?.length ?? 0) ? (
            <Text style={text.secondary}>{copy.andMore((row.problemsCount ?? 0) - (row.problems?.length ?? 0))}</Text>
          ) : null}
          <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
            <Button label={copy.timeline.openInPanel} onPress={() => openReviewsPanel(row.workspaceId, row.runId)} />
            {row.phase === "done" ? (
              <Button label={copy.sendFindings} accessibilityLabel={copy.send.title} icon="Send" variant="primary" onPress={() => setSending(true)} />
            ) : null}
          </View>
        </View>
      ) : null}
      {row.phase === "done" ? (
        <SendFindingsModal
          open={sending}
          onClose={() => setSending(false)}
          runId={row.runId}
          workspaceId={row.workspaceId}
          defaultAgentId={agentId}
        />
      ) : null}
    </View>
  );
}
