import { ExternalLink, Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { CheckResult } from "../../shared/run-state";
import { copy } from "../copy";
import { formatRelative } from "../format";
import { type SetupLine, refreshProblemLine, setupLine } from "../run-view";
import { openRepoSettings } from "../store";
import { Button, Card, CardRow, CardTitle, CodeBlock, ErrorLine, IconButton, StatusIcon, WarningLine, useText, useUi } from "../ui-kit";

export const ENTIRE_DOCS_URL = "https://docs.entire.com";

export function NotGitNotice() {
  const text = useText();
  const { theme } = useUi();
  return (
    <View style={{ flexDirection: "row", gap: 8 }}>
      <Icon name="Info" size={14} color={theme.colors.foregroundMuted} />
      <Text style={[text.body, { flex: 1 }]}>{copy.notGit}</Text>
    </View>
  );
}

export function SetupCallToAction({ directory }: { directory?: string }) {
  const text = useText();
  const { width } = useUi();
  return (
    <View style={{ gap: 8 }}>
      <Text accessibilityRole="header" style={text.sectionTitle}>
        {copy.setupTitle}
      </Text>
      <Text style={text.secondary}>{copy.setupBody}</Text>
      <Button label={copy.setupButton} variant="primary" fullWidth={width === "narrow"} onPress={() => openRepoSettings(directory)} />
      <Text style={text.secondary}>{copy.setupFootnote}</Text>
    </View>
  );
}

export interface ChecksData {
  checks: CheckResult[];
  entireVersion?: string;
  checkedAt: string;
}

function lineStatus(line: SetupLine) {
  switch (line.kind) {
    case "running":
      return { kind: "spinner", tone: "running", label: copy.checking } as const;
    case "unchecked":
      return { kind: "circle", tone: "neutral", label: line.text } as const;
    case "ok":
      return { kind: "check", tone: "success", label: line.text } as const;
    case "warnings":
      return { kind: "warning", tone: "warning", label: line.text } as const;
    default:
      return { kind: "x", tone: "danger", label: line.text } as const;
  }
}

/** The setup line under the header and, when something is not fine, the Checks card. */
export function SetupStatus({
  data,
  error,
  now,
  refreshing,
  onRefresh,
}: {
  data?: ChecksData;
  error?: string;
  now: number;
  refreshing: boolean;
  onRefresh(): void;
}) {
  const text = useText();
  const { width } = useUi();
  const line = setupLine(
    data && !refreshing ? { items: data.checks, entireVersion: data.entireVersion } : undefined,
    error !== undefined && !refreshing,
  );
  const items = data?.checks.filter((item) => item.level !== "ok") ?? [];
  // While checking again the spinner says enough; afterwards the failure, red only without a result.
  const problem =
    error !== undefined && !refreshing
      ? refreshProblemLine({ subject: "checks", message: error, kept: data !== undefined, ...(data ? { checkedAt: data.checkedAt } : {}), now })
      : undefined;
  const worst = items.some((item) => item.level === "blocker") ? "danger" : items.some((item) => item.level === "warning") ? "warning" : "neutral";
  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <StatusIcon status={lineStatus(line)} size={12} />
        <Text style={[text.secondary, { flex: 1 }]} accessibilityLiveRegion="polite">
          {line.text}
        </Text>
        {data && width !== "narrow" ? <Text style={text.meta}>{copy.checkedAgo(formatRelative(data.checkedAt, now))}</Text> : null}
        {/* After a first check that failed, "Try again" below is the one way to check again. */}
        {problem?.tone === "danger" ? null : (
          <IconButton icon="RefreshCw" accessibilityLabel={copy.checkAgain} onPress={onRefresh} disabled={refreshing} />
        )}
      </View>
      {problem?.tone === "warning" ? <WarningLine message={problem.text} /> : null}
      {problem?.tone === "danger" ? (
        <View style={{ gap: 6 }}>
          <ErrorLine message={problem.text} />
          <Button label={copy.tryAgain} accessibilityLabel={copy.tryAgainChecks} icon="RefreshCw" onPress={onRefresh} />
        </View>
      ) : null}
      {items.length > 0 ? (
        <Card tone={worst}>
          <CardTitle icon="ListChecks" title={copy.checksTitle} />
          {items.map((item) => (
            <CheckRow key={`${item.id}-${item.title}`} item={item} />
          ))}
        </Card>
      ) : null}
    </View>
  );
}

function CheckRow({ item }: { item: CheckResult }) {
  const text = useText();
  const status =
    item.level === "blocker"
      ? ({ kind: "x", tone: "danger", label: "Blocker" } as const)
      : item.level === "warning"
        ? ({ kind: "warning", tone: "warning", label: "Warning" } as const)
        : ({ kind: "info", tone: "neutral", label: "Note" } as const);
  return (
    <CardRow>
      <View style={{ flexDirection: "row", gap: 8, alignItems: "center" }}>
        <StatusIcon status={status} size={12} />
        <Text style={[text.cardTitle, { flex: 1 }]}>{item.title}</Text>
      </View>
      <View style={{ marginLeft: 20, gap: 6 }}>
        {item.detail ? <Text style={text.secondary}>{item.detail}</Text> : null}
        {item.command ? <CodeBlock text={item.command} copyLabel={copy.copy} /> : null}
        {item.action ? (
          <View style={{ flexDirection: "row", gap: 12, alignItems: "center", flexWrap: "wrap" }}>
            <Button label={copy.openSettingsButton} onPress={() => openRepoSettings()} />
            {item.action === "install-entire" ? <ExternalLink href={ENTIRE_DOCS_URL}>{copy.installEntire}</ExternalLink> : null}
          </View>
        ) : null}
      </View>
    </CardRow>
  );
}
