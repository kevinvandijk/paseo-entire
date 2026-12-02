import { useState } from "react";
import { ActivityIndicator, Text, View } from "react-native";
import { describeGateValue, humanizeKey, itemLabel, summarizeGate } from "../../shared/gate-summary";
import type { GateState } from "../../shared/run-state";
import { copy } from "../copy";
import { formatClock, formatRelative } from "../format";
import { gateCardBody, refreshProblemLine } from "../run-view";
import { Badge, Button, Card, CardRow, CardTitle, CodeBlock, Disclosure, ErrorLine, IconButton, TextButton, WarningLine, useText, useUi } from "../ui-kit";

const MAX_DEPTH = 4;

type MaybeOpen = boolean | undefined;

/** The gate's status command output: a recognized summary, a readable tree, and the raw JSON. */
export function GateCard({
  gate,
  loading,
  refreshing,
  statusCommand,
  duringRun,
  now,
  error,
  onRefresh,
}: {
  gate: GateState | null | undefined;
  loading: boolean;
  refreshing: boolean;
  /** Why the gate status could not be read (the RPC failed); the last result stays shown. */
  error?: string;
  statusCommand: string;
  duringRun: boolean;
  now: number;
  onRefresh(): void;
}) {
  const text = useText();
  const { theme } = useUi();
  const [rawOpen, setRawOpen] = useState(false);
  const summary = gate?.json !== undefined ? summarizeGate(gate.json) : undefined;
  const [detailsOpen, setDetailsOpen] = useState<MaybeOpen>(undefined);
  const showDetails = detailsOpen ?? !summary?.recognized;
  const body = gateCardBody({ loading, refreshing, hasGate: Boolean(gate), ...(error ? { error } : {}) });
  const problem =
    error !== undefined && !refreshing && (body === "error" || body === "gate")
      ? refreshProblemLine({ subject: "gate", message: error, kept: body === "gate", ...(gate?.checkedAt ? { checkedAt: gate.checkedAt } : {}), now })
      : undefined;
  const trailing = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
      {gate?.checkedAt ? <Text style={text.meta}>{formatRelative(gate.checkedAt, now)}</Text> : null}
      <IconButton icon="RefreshCw" accessibilityLabel={copy.refreshGate} onPress={onRefresh} disabled={refreshing} />
    </View>
  );
  return (
    <Card>
      <CardTitle icon="ShieldCheck" title={copy.gateTitle} trailing={trailing} />
      <CardRow>
        {/* A failed refresh says so first: what follows is the kept, older result. */}
        {body === "gate" && problem ? <WarningLine message={problem.text} /> : null}
        {body === "loading" ? (
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <ActivityIndicator size="small" color={theme.colors.accent} />
            <Text style={text.secondary}>{copy.gateLoading(statusCommand)}</Text>
          </View>
        ) : body === "error" ? (
          <View style={{ gap: 6 }}>
            <ErrorLine message={problem?.text ?? copy.gateUnavailable(error ?? "")} />
            <Button label={copy.tryAgain} accessibilityLabel={copy.tryAgainGate} icon="RefreshCw" onPress={onRefresh} />
          </View>
        ) : !gate ? null : gate.state === "timeout" ? (
          <Text style={text.warning}>{copy.gateTimeout}</Text>
        ) : gate.state === "failed" && gate.json === undefined ? (
          <View style={{ gap: 6 }}>
            <Text accessibilityRole="alert" style={text.danger}>
              {copy.gateFailed(gate.exitCode)}
            </Text>
            {gate.output ? <CodeBlock text={gate.output} /> : null}
            <Button label={copy.tryAgain} accessibilityLabel={copy.tryAgainStatusCommand} icon="RefreshCw" onPress={onRefresh} />
          </View>
        ) : gate.state === "not-json" ? (
          <View style={{ gap: 6 }}>
            <Text style={text.warning}>{copy.gateNotJson}</Text>
            {gate.output ? <CodeBlock text={gate.output.slice(0, 2000)} /> : null}
          </View>
        ) : (
          <View style={{ gap: 6 }}>
            {summary?.badge ? <Badge label={summary.badge.label} tone={summary.badge.tone} /> : null}
            {summary?.bullets.map((bullet, index) => (
              <Text key={index} style={text.body}>
                {`• ${bullet}`}
              </Text>
            ))}
            {summary && summary.more > 0 ? <Text style={text.secondary}>{copy.andMore(summary.more)}</Text> : null}
            <Disclosure label={copy.gateDetails} expanded={showDetails} onToggle={() => setDetailsOpen(!showDetails)} />
            {showDetails ? <GateTree value={gate.json} depth={1} now={now} /> : null}
            <Disclosure label={copy.gateRawJson} expanded={rawOpen} onToggle={() => setRawOpen(!rawOpen)} />
            {rawOpen ? <CodeBlock text={JSON.stringify(gate.json, null, 2) ?? ""} copyLabel={copy.copyGateJson} /> : null}
          </View>
        )}
        {duringRun && gate ? <Text style={text.secondary}>{copy.gateDuringRun}</Text> : null}
      </CardRow>
    </Card>
  );
}

function GateTree({ value, depth, now }: { value: unknown; depth: number; now: number }) {
  const entries: [string, unknown][] = Array.isArray(value)
    ? value.map((item, index) => [itemLabel(item, index), item])
    : value !== null && typeof value === "object"
      ? Object.entries(value as Record<string, unknown>).map(([key, item]) => [humanizeKey(key), item])
      : [];
  return (
    <View style={{ marginLeft: depth > 1 ? 12 : 0, gap: 2 }}>
      {entries.map(([label, item], index) => (
        <GateEntry key={`${label}-${index}`} label={label} value={item} depth={depth} now={now} />
      ))}
    </View>
  );
}

function GateEntry({ label, value, depth, now }: { label: string; value: unknown; depth: number; now: number }) {
  const text = useText();
  const [open, setOpen] = useState(false);
  const [more, setMore] = useState(false);
  const shown = describeGateValue(value);
  if (shown.kind === "object" || shown.kind === "array") {
    const count = shown.kind === "object" ? copy.fields(shown.count) : copy.items(shown.count);
    return (
      <View>
        <Disclosure label={`${label}: ${count}`} expanded={open} onToggle={() => setOpen(!open)} />
        {open ? (
          depth >= MAX_DEPTH ? (
            <Text style={[text.secondary, { marginLeft: 20 }]}>{copy.seeRawJson}</Text>
          ) : (
            <GateTree value={value} depth={depth + 1} now={now} />
          )
        ) : null}
      </View>
    );
  }
  let rendered: string;
  let muted = false;
  let a11y: string | undefined;
  switch (shown.kind) {
    case "none":
      rendered = copy.none;
      muted = true;
      break;
    case "boolean":
      rendered = shown.value ? copy.yes : copy.no;
      break;
    case "time":
      rendered = formatClock(shown.iso, now);
      a11y = shown.iso;
      break;
    case "hex":
      rendered = shown.short;
      a11y = shown.full;
      break;
    case "number":
      rendered = shown.text;
      break;
    default:
      rendered = shown.text;
  }
  const long = shown.kind === "text" && shown.long;
  return (
    <View style={{ flexDirection: "row", gap: 8, paddingVertical: 1 }}>
      <Text style={[text.secondary, { width: "40%" }]}>{label}</Text>
      <View style={{ flex: 1 }}>
        <Text
          selectable
          accessibilityLabel={a11y}
          style={muted ? text.secondary : text.body}
          numberOfLines={long && !more ? 3 : undefined}
        >
          {shown.kind === "hex" && more ? shown.full : rendered}
        </Text>
        {long || shown.kind === "hex" ? <TextButton label={more ? copy.showLess : copy.showMore} onPress={() => setMore(!more)} /> : null}
      </View>
    </View>
  );
}
