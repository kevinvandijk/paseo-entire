import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Markdown } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { formatCommandLine } from "../../shared/command-line";
import type { PanelRepo, PanelRun, SentFindings } from "../../shared/panel";
import { displayBase, findingsCommand, formatTimer, judgeSummaryText, verdictDisplay } from "../../shared/review-format";
import { getRunDetailRpc, startReviewRpc, stopReviewRpc } from "../../shared/rpc";
import { copy } from "../copy";
import { formatClock, formatRelative, formatTimeOfDay } from "../format";
import { QUERY_ROOT, useAgentTitle } from "../hooks";
import {
  canStop,
  countsLine,
  failureReason,
  finishedSections,
  finishedTitle,
  hasFindings,
  judgeLine,
  judgeName,
  liveTitle,
  detailLoadProblem,
  originText,
  outputArea,
  reviewerLines,
  runDurationMs,
  runStatus,
  subStepLine,
  type ReviewerLine,
} from "../run-view";
import { SendFindingsModal } from "../send-findings";
import { openRepoSettings } from "../store";
import {
  Badge,
  Button,
  Card,
  CardRow,
  CardTitle,
  CodeBlock,
  Dialog,
  Disclosure,
  ErrorLine,
  StatusIcon,
  TextButton,
  useText,
  useUi,
} from "../ui-kit";

export interface RunContext {
  repo: PanelRepo;
  now: number;
  sent: SentFindings[];
  /** Refetch the panel state (after a stop, start or send). */
  onChanged(): void;
  openAgent?(agentId: string): void;
}

/** The run card: the active run, or else the latest one. */
export function RunCard({ run, context }: { run: PanelRun; context: RunContext }) {
  const finished = run.phase === "done" || run.phase === "failed" || run.phase === "stopped";
  return <Card>{finished ? <FinishedRun run={run} context={context} /> : <LiveRun run={run} context={context} />}</Card>;
}

function OriginLine({ run, context }: { run: PanelRun; context: RunContext }) {
  const text = useText();
  const title = useAgentTitle(run.startingAgentId);
  if (run.origin === "external") return <Text style={text.secondary}>{copy.startedOutside}</Text>;
  const line = originText(run, title);
  if (run.startingAgentId && context.openAgent) {
    const agentId = run.startingAgentId;
    return (
      <Pressable accessibilityRole="link" accessibilityLabel={line} onPress={() => context.openAgent?.(agentId)}>
        <Text style={[text.secondary, { textDecorationLine: "underline" }]}>{line}</Text>
      </Pressable>
    );
  }
  return <Text style={text.secondary}>{line}</Text>;
}

function ScopeLine({ run }: { run: PanelRun }) {
  const text = useText();
  if (!run.scope) return null;
  const parts = [`${run.scope.branch} vs ${displayBase(run.scope.base)}`];
  if (run.scope.commits !== undefined) parts.push(`${run.scope.commits} ${run.scope.commits === 1 ? "commit" : "commits"}`);
  if (run.scope.filesChanged !== undefined) parts.push(`${run.scope.filesChanged} ${run.scope.filesChanged === 1 ? "file" : "files"} changed`);
  if ((run.scope.uncommitted ?? 0) > 0) parts.push(`${run.scope.uncommitted} uncommitted`);
  return <Text style={text.secondary}>{parts.join(" · ")}</Text>;
}

function LiveRun({ run, context }: { run: PanelRun; context: RunContext }) {
  const text = useText();
  const { width } = useUi();
  const [stopping, setStopping] = useState(false);
  const status = runStatus(run);
  const subStep = subStepLine(run, context.repo);
  const gateOnly = run.origin === "external" && run.reviewers.length === 0 && run.gate?.roundRunning;
  const judge = judgeLine(run, context.now);
  return (
    <View>
      <CardRow first>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <StatusIcon status={status} />
          <Text style={text.cardTitle}>{liveTitle(run)}</Text>
          <Text style={[text.secondary, text.tabular]}>{formatTimer(runDurationMs(run, context.now))}</Text>
          <View style={{ flex: 1 }} />
          {run.origin === "external" ? <Badge label={copy.outsidePaseo} tone="neutral" /> : null}
          {canStop(run) ? (
            <Button label={copy.stop} accessibilityLabel={copy.stopReview} icon="Square" variant="danger" onPress={() => setStopping(true)} />
          ) : null}
        </View>
        {gateOnly ? (
          <Text style={text.secondary}>{copy.gateRoundRunningBody(context.repo.markerFile ?? "The round marker")}</Text>
        ) : subStep ? (
          <Text style={text.secondary} accessibilityLiveRegion="polite">
            {subStep}
          </Text>
        ) : null}
        <ScopeLine run={run} />
        <OriginLine run={run} context={context} />
        {run.extraPrompt ? (
          <Text style={text.secondary} numberOfLines={2}>
            {copy.extraPromptLine(run.extraPrompt)}
          </Text>
        ) : null}
        <Text style={text.monoMuted} numberOfLines={1} selectable>
          {formatCommandLine(run.command)}
        </Text>
      </CardRow>
      {run.reviewers.length > 0 || judge ? (
        <>
          <SectionTitle icon="Users" title={copy.reviewersTitle} />
          {run.reviewers.length > 0
            ? reviewerLines(run, context.now).map((line) => <ReviewerRow key={line.key} line={line} wide={width === "wide"} />)
            : null}
          {judge && run.reviewers.length > 0 ? (
            <CardRow>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <StatusIcon status={judge.status} size={12} />
                <Text style={text.body}>{copy.judgeLabel(judge.label)}</Text>
              </View>
              <Text style={[text.secondary, { marginLeft: 20 }]}>{judge.text}</Text>
            </CardRow>
          ) : null}
          {run.phase === "reviewing" ? (
            <CardRow>
              <Text style={text.secondary}>{copy.reviewersFootnote}</Text>
            </CardRow>
          ) : null}
        </>
      ) : null}
      <Notes notes={run.stderrNotes} />
      <StopModal run={run} repo={context.repo} open={stopping} onClose={() => setStopping(false)} onStopped={context.onChanged} />
    </View>
  );
}

function SectionTitle({ icon, title, tone }: { icon: string; title: string; tone?: "warning" }) {
  const { theme } = useUi();
  return (
    <View style={{ borderTopWidth: 1, borderTopColor: theme.colors.border }}>
      <CardTitle icon={icon} title={title} tone={tone} />
    </View>
  );
}

function ReviewerRow({ line, wide, children }: { line: ReviewerLine; wide: boolean; children?: ReactNode }) {
  const text = useText();
  const second = (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap", flex: wide ? 1 : undefined }}>
      {line.badge ? <Badge label={line.badge.label} tone={line.badge.tone} /> : null}
      {line.text ? <Text style={text.secondary}>{line.text}</Text> : null}
    </View>
  );
  return (
    <CardRow>
      <View style={{ flexDirection: wide ? "row" : "column", gap: wide ? 12 : 2, alignItems: wide ? "center" : "stretch" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, width: wide ? "40%" : undefined }}>
          <StatusIcon status={line.status} size={12} />
          <Text style={text.body} numberOfLines={wide ? 1 : undefined}>
            {line.label}
          </Text>
        </View>
        <View style={{ marginLeft: wide ? 0 : 20, flex: wide ? 1 : undefined }}>{second}</View>
        {line.meta ? (
          <Text style={[text.meta, text.tabular, { marginLeft: wide ? 0 : 20, textAlign: wide ? "right" : "left" }]}>{line.meta}</Text>
        ) : null}
      </View>
      {children}
    </CardRow>
  );
}

function Notes({ notes }: { notes: readonly string[] }) {
  const text = useText();
  const [open, setOpen] = useState(false);
  if (notes.length === 0) return null;
  return (
    <CardRow>
      <Disclosure label={copy.notesTitle(notes.length)} expanded={open} onToggle={() => setOpen(!open)} />
      {open
        ? notes.map((note, index) => (
            <Text key={index} selectable style={[text.secondary, { marginLeft: 20 }]}>
              {note}
            </Text>
          ))
        : null}
    </CardRow>
  );
}

function StopModal({
  run,
  repo,
  open,
  onClose,
  onStopped,
}: {
  run: PanelRun;
  repo: PanelRepo;
  open: boolean;
  onClose(): void;
  onStopped(): void;
}) {
  const text = useText();
  const { compact } = useUi();
  const stop = useRpc(stopReviewRpc);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MaybeText>(null);
  const finishing = run.phase === "finishing";
  const commandLine = formatCommandLine(run.command);
  const confirm = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await stop({ runId: run.id });
      if (!result.ok) {
        setError(copy.couldNotStop(result.error.message));
        return;
      }
      onStopped();
      onClose();
    } catch (failure) {
      setError(copy.couldNotStop(failure instanceof Error ? failure.message : String(failure)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog title={copy.stopTitle} open={open} onOpenChange={(next) => (next ? undefined : onClose())}>
        <Text style={text.body}>{finishing ? copy.stopBodyFinishing(commandLine) : copy.stopBody}</Text>
        {repo.mode === "command" ? <Text style={text.body}>{copy.stopCustomNote}</Text> : null}
        {error ? <ErrorLine message={error} /> : null}
        <View style={{ flexDirection: "row", gap: 8, justifyContent: "flex-end" }}>
          <Button label={copy.keepRunning} onPress={onClose} style={compact ? { flex: 1 } : undefined} />
          <Button
            label={copy.stopReview}
            icon="Square"
            variant="danger"
            busy={busy}
            onPress={() => void confirm()}
            style={compact ? { flex: 1 } : undefined}
          />
        </View>
    </Dialog>
  );
}

// Named so generic arguments stay capitalized for the client audit.
type MaybeText = string | null;
type ReviewerKey = string;
type ReviewerKeys = ReadonlySet<ReviewerKey>;

function FinishedRun({ run, context }: { run: PanelRun; context: RunContext }) {
  const text = useText();
  const title = useAgentTitle(run.startingAgentId);
  return (
    <View>
      <CardRow first>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <StatusIcon status={runStatus(run)} />
          <Text style={[text.cardTitle, text.tabular]} accessibilityLiveRegion="polite">
            {finishedTitle(run, context.now)}
          </Text>
        </View>
        <Text style={text.secondary}>
          {[formatClock(run.startedAt ?? run.createdAt, context.now), originText(run, title)].filter(Boolean).join(" · ")}
        </Text>
      </CardRow>
      <RunBody run={run} context={context} />
    </View>
  );
}

/** The body of a finished run (J, K, L), in the run card or expanded in History. */
export function RunBody({ run, context }: { run: PanelRun; context: RunContext }) {
  const rpcDetail = useRpc(getRunDetailRpc);
  const detail = useQuery({
    queryKey: [QUERY_ROOT, "detail", run.id],
    queryFn: async () => {
      const result = await rpcDetail({ runId: run.id });
      // The code tells a run the daemon no longer has (no retry helps) from a failed request.
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code });
      return result.detail;
    },
    retry: (failures, error) => detailLoadProblem(error).retryable && failures < 3,
    enabled: run.phase === "done" || run.phase === "failed",
    staleTime: Infinity,
    gcTime: Infinity,
  });
  // A failed load says so once, where the output would be, with "Try again" when that can help; a
  // missing output says nothing.
  const problem = detail.isError && !detail.data ? detailLoadProblem(detail.error) : undefined;
  const load: OutputLoad = {
    loading: detail.isLoading,
    ...(problem ? { error: problem.text, retryable: problem.retryable, retrying: detail.isFetching } : {}),
    retry: () => void detail.refetch(),
  };
  if (run.phase === "failed") return <FailedBody run={run} context={context} outputTail={detail.data?.outputTail} load={load} />;
  if (run.phase === "stopped") return <StoppedBody run={run} context={context} />;
  return <DoneBody run={run} context={context} outputs={detail.data?.reviewerOutputs} load={load} />;
}

/** How a finished run's details (reviewer outputs, output tail) are loading. */
interface OutputLoad {
  loading: boolean;
  /** The sentence to show when the load failed. */
  error?: string;
  retryable?: boolean;
  retrying?: boolean;
  retry(): void;
}

function LoadFailed({ load }: { load: OutputLoad }) {
  const text = useText();
  // Gone for good: a plain statement, nothing to retry.
  if (!load.retryable) return <Text style={text.secondary}>{load.error}</Text>;
  return (
    <View style={{ gap: 6 }}>
      <ErrorLine message={load.error ?? ""} />
      <Button
        label={copy.tryAgain}
        accessibilityLabel={copy.tryAgainFullOutput}
        icon="RefreshCw"
        busy={load.retrying === true}
        onPress={load.retry}
      />
    </View>
  );
}

function DoneBody({
  run,
  context,
  outputs,
  load,
}: {
  run: PanelRun;
  context: RunContext;
  outputs?: Record<string, string>;
  load: OutputLoad;
}) {
  const text = useText();
  const { width } = useUi();
  const verdict = verdictDisplay(run.verdict);
  const [sending, setSending] = useState(false);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const lastSent = context.sent.at(-1);
  const lines = reviewerLines(run, context.now);
  const [expanded, setExpanded] = useState<ReviewerKeys>(() => new Set(lines.length === 1 ? [lines[0]!.key] : []));
  const toggle = (key: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const judge = judgeName(run);
  const summary = run.judgeSummary ? judgeSummaryText(run.judgeSummary) : "";
  const longSummary = summary.split("\n").length > 6 || summary.length > 480;
  return (
    <View>
      <CardRow>
        <Badge label={verdict.value} tone={verdict.tone} />
        {verdict.known ? null : <Text style={text.body}>{copy.noVerdictText}</Text>}
        {summary ? (
          <View style={{ maxHeight: longSummary && !summaryOpen ? 114 : undefined, overflow: "hidden" }}>
            <Markdown>{summary}</Markdown>
          </View>
        ) : null}
        {summary && longSummary ? (
          <TextButton label={summaryOpen ? copy.showLess : copy.showMore} onPress={() => setSummaryOpen(!summaryOpen)} />
        ) : null}
        {judge ? <Text style={text.secondary}>{copy.judgeLine(judge)}</Text> : null}
        <Text style={text.secondary}>{countsLine(run)}</Text>
        <Button
          label={hasFindings(run) ? copy.sendFindings : copy.sendResult}
          accessibilityLabel={copy.send.title}
          icon="Send"
          variant={hasFindings(run) ? "primary" : "secondary"}
          fullWidth={width === "narrow"}
          onPress={() => setSending(true)}
          style={{ marginTop: 6 }}
        />
        {lastSent ? (
          <Text style={text.secondary}>{copy.sentTo(lastSent.agentTitle ?? copy.untitledAgent, formatRelative(lastSent.at, context.now))}</Text>
        ) : null}
      </CardRow>
      {finishedSections(run).includes("problems") ? <Problems run={run} /> : null}
      {lines.length > 0 ? (
        <>
          <SectionTitle icon="Users" title={copy.reviewersTitle} />
          {/* One results error for the run, not one per expanded reviewer. */}
          {load.error && !load.loading ? (
            <CardRow first>
              <LoadFailed load={load} />
            </CardRow>
          ) : null}
          {lines.map((line) => (
            <ReviewerOutputRow
              key={line.key}
              line={line}
              output={outputs?.[line.key]}
              load={load}
              expanded={expanded.has(line.key)}
              onToggle={() => toggle(line.key)}
              wide={width === "wide"}
            />
          ))}
        </>
      ) : null}
      {run.findingsHandle ? (
        <>
          <SectionTitle icon="SquareTerminal" title={copy.browseInEntire} />
          <CardRow first>
            <CodeBlock text={findingsCommand(run.findingsHandle)} copyLabel={copy.copyFindingsCommand} />
          </CardRow>
        </>
      ) : null}
      <Notes notes={run.stderrNotes} />
      <SendFindingsModal
        open={sending}
        onClose={() => setSending(false)}
        runId={run.id}
        workspaceId={run.workspaceId}
        defaultAgentId={run.startingAgentId}
        onSent={context.onChanged}
      />
    </View>
  );
}

const OUTPUT_CLAMP = 360;

function ReviewerOutputRow({
  line,
  output,
  load,
  expanded,
  onToggle,
  wide,
}: {
  line: ReviewerLine;
  output?: string;
  load: OutputLoad;
  expanded: boolean;
  onToggle(): void;
  wide: boolean;
}) {
  const text = useText();
  const { theme } = useUi();
  const [showAll, setShowAll] = useState(false);
  const [height, setHeight] = useState(0);
  const area = outputArea({ loading: load.loading, ...(load.error ? { error: load.error } : {}), ...(output ? { output } : {}) });
  return (
    <CardRow>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={copy.showDetails(line.label)}
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={{ gap: 2 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <StatusIcon status={line.status} size={12} />
          <Text style={[text.body, { flex: 1 }]} numberOfLines={wide ? 1 : undefined}>
            {line.label}
          </Text>
          <View style={{ transform: [{ rotate: expanded ? "90deg" : "0deg" }] }}>
            <Icon name="ChevronRight" size={14} color={theme.colors.foregroundMuted} />
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginLeft: 20, flexWrap: "wrap" }}>
          {line.badge ? <Badge label={line.badge.label} tone={line.badge.tone} /> : null}
          {line.text ? <Text style={text.secondary}>{line.text}</Text> : null}
        </View>
      </Pressable>
      {/* A failed load shows once under "Reviewers", so an expanded row has nothing to add. */}
      {expanded && (area === "loading" || area === "output") ? (
        <View style={{ marginLeft: 20, borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, marginTop: 6 }}>
          {area === "loading" ? (
            <Text style={text.secondary}>{copy.loadingFullOutput}</Text>
          ) : output ? (
            <>
              <View
                style={{ maxHeight: showAll ? undefined : OUTPUT_CLAMP, overflow: "hidden" }}
                onLayout={(event) => setHeight(event.nativeEvent.layout.height)}
              >
                <Markdown>{output}</Markdown>
              </View>
              {height >= OUTPUT_CLAMP || showAll ? (
                <TextButton label={showAll ? copy.showLess : copy.showAll} onPress={() => setShowAll(!showAll)} />
              ) : null}
            </>
          ) : null}
        </View>
      ) : null}
    </CardRow>
  );
}

function Problems({ run }: { run: PanelRun }) {
  const text = useText();
  if (run.problems.length === 0) return null;
  return (
    <>
      <SectionTitle icon="TriangleAlert" title={copy.problemsTitle(run.problems.length)} tone="warning" />
      {run.problems.map((problem, index) => (
        <CardRow key={`${problem.code}-${index}`} first={index === 0}>
          <Text style={text.cardTitle}>{problem.title}</Text>
          {problem.detail ? <Text style={text.secondary}>{problem.detail}</Text> : null}
          {problem.command ? <CodeBlock text={problem.command} copyLabel={copy.copy} /> : null}
          {problem.paths && problem.paths.length > 0 ? (
            <View>
              {problem.paths.slice(0, 5).map((path) => (
                <Text key={path} selectable style={text.monoMuted}>
                  {path}
                </Text>
              ))}
              {problem.paths.length > 5 ? <Text style={text.secondary}>{copy.andMore(problem.paths.length - 5)}</Text> : null}
            </View>
          ) : null}
        </CardRow>
      ))}
    </>
  );
}

const OUTPUT_LINES = 60;

function FailedBody({
  run,
  context,
  outputTail,
  load,
}: {
  run: PanelRun;
  context: RunContext;
  outputTail?: string;
  load: OutputLoad;
}) {
  const text = useText();
  const start = useRpc(startReviewRpc);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<MaybeText>(null);
  const output = outputTail?.trimEnd().split("\n").slice(-OUTPUT_LINES).join("\n");
  const area = outputArea({ loading: load.loading, ...(load.error ? { error: load.error } : {}), ...(output ? { output } : {}) });
  const spawnFailed = run.failure?.startsWith("Could not start") ?? false;
  const showSettings = spawnFailed || (context.repo.mode === "command" && typeof run.exitCode === "number");
  const retry = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await start({ workspaceId: run.workspaceId, ...(run.extraPrompt ? { extraPrompt: run.extraPrompt } : {}) });
      if (!result.ok) setError(copy.couldNotStart(result.error.message));
      else context.onChanged();
    } catch (failure) {
      setError(copy.couldNotStart(failure instanceof Error ? failure.message : String(failure)));
    } finally {
      setBusy(false);
    }
  };
  return (
    <View>
      <CardRow>
        <Text style={text.body}>{failureReason(run)}</Text>
      </CardRow>
      {finishedSections(run).includes("problems") ? <Problems run={run} /> : null}
      {area === "loading" ? (
        <CardRow>
          <Text style={text.secondary}>{copy.loadingFullOutput}</Text>
        </CardRow>
      ) : area === "error" ? (
        <>
          <SectionTitle icon="SquareTerminal" title={copy.outputTitle} />
          <CardRow first>
            <LoadFailed load={load} />
          </CardRow>
        </>
      ) : output ? (
        <>
          <SectionTitle icon="SquareTerminal" title={copy.outputTitle} />
          <CardRow first>
            <CodeBlock text={output} copyLabel={copy.copyOutput} />
          </CardRow>
        </>
      ) : null}
      <CardRow>
        <View style={{ flexDirection: "row", gap: 8, flexWrap: "wrap" }}>
          {run.origin === "plugin" ? (
            <Button label={copy.startAgain} accessibilityLabel={copy.startAgainLabel} icon="Play" busy={busy} onPress={() => void retry()} />
          ) : null}
          {showSettings ? <Button label={copy.openSettingsButton} onPress={() => openRepoSettings()} /> : null}
        </View>
        {error ? <ErrorLine message={error} /> : null}
      </CardRow>
      <Notes notes={run.stderrNotes} />
    </View>
  );
}

function StoppedBody({ run, context }: { run: PanelRun; context: RunContext }) {
  const text = useText();
  const { width } = useUi();
  const lines = reviewerLines(run, context.now);
  const at = run.endedAt ? formatTimeOfDay(run.endedAt) : "";
  return (
    <View>
      <CardRow>
        <Text style={text.body}>{run.origin === "plugin" && at ? copy.stoppedByYou(at) : copy.stoppedOutside}</Text>
      </CardRow>
      {finishedSections(run).includes("problems") ? <Problems run={run} /> : null}
      {lines.length > 0 ? (
        <>
          <SectionTitle icon="Users" title={copy.reviewersTitle} />
          {lines.map((line) => (
            <ReviewerRow key={line.key} line={line} wide={width === "wide"} />
          ))}
        </>
      ) : null}
      <Notes notes={run.stderrNotes} />
    </View>
  );
}
