import { gateMessageLines } from "../shared/gate-summary";
import { type RpcFailure, type RunDetail, rpcFailure } from "../shared/rpc";
import { agentLabel, findingsCommand, reviewerLabel, verdictDisplay } from "../shared/review-format";
import type { GateState, RunState } from "../shared/run-state";
import type { SentFindings } from "../shared/panel";
import type { PaseoApi } from "./workspaces";

/** Messages longer than this shorten each reviewer output in proportion. */
export const MESSAGE_LIMIT = 20_000;

export interface FindingsMessageInput {
  run: RunState;
  detail: RunDetail;
  repoLabel: string;
  gate?: GateState | null;
  note?: string;
  /** Formats the run's time; defaults to the daemon's locale and time zone. */
  formatTime?: (iso: string) => string;
}

function defaultTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(
    new Date(iso),
  );
}

function shortenNotice(handle: string | undefined): string {
  return handle ? `[Shortened. Full text: ${findingsCommand(handle)}]` : "[Shortened.]";
}

/**
 * The message "Send findings to agent" sends: plain Markdown, reviewer text verbatim, plugin
 * lines in English. Sections without data are left out.
 */
export function buildFindingsMessage(input: FindingsMessageInput): string {
  const { run, detail } = input;
  const formatTime = input.formatTime ?? defaultTime;

  const head: string[] = [];
  const scope = run.scope ? `, ${run.scope.branch} vs ${run.scope.base}` : "";
  const when = run.startedAt ?? run.createdAt;
  head.push(`Entire review of ${input.repoLabel}${scope} (${formatTime(when)})`);
  head.push(`Verdict: ${verdictDisplay(run.verdict).value}`);
  const judgeText = detail.judgeText ?? run.judgeSummary;
  if (judgeText) {
    const judge = run.judge ? agentLabel(run.judge.agent, run.judge.model) : "";
    head.push(`Judge${judge ? ` (${judge})` : ""}: ${judgeText.trim()}`);
  }

  const reviewers = run.reviewers
    .map((reviewer) => ({
      title: `## ${reviewerLabel(reviewer)}: ${verdictDisplay(reviewer.verdict).value}`,
      output: (detail.reviewerOutputs[reviewer.key] ?? "").trim(),
    }))
    .filter((section) => section.output.length > 0);

  const tail: string[][] = [];
  const gate = input.gate?.json !== undefined ? gateMessageLines(input.gate.json) : [];
  if (gate.length > 0) tail.push(gate);
  if (run.problems.length > 0) {
    tail.push([
      "Problems noticed by Entire Reviews:",
      ...run.problems.map((problem) => {
        const paths = problem.paths && problem.paths.length > 0 ? `: ${problem.paths.slice(0, 10).join(", ")}${problem.paths.length > 10 ? `, and ${problem.paths.length - 10} more` : ""}` : "";
        return `- ${problem.title}${paths}`;
      }),
    ]);
  }
  if (run.findingsHandle) tail.push([`Full findings: ${findingsCommand(run.findingsHandle)}`]);

  const note = input.note?.trim();
  const compose = (outputs: string[]) =>
    [
      ...(note ? [note] : []),
      head.join("\n"),
      ...reviewers.map((section, index) => `${section.title}\n${outputs[index]}`),
      ...tail.map((lines) => lines.join("\n")),
    ].join("\n\n");

  const full = compose(reviewers.map((section) => section.output));
  if (full.length <= MESSAGE_LIMIT || reviewers.length === 0) return full;

  // Shorten every reviewer output by the same share, keeping the start of each.
  const notice = shortenNotice(run.findingsHandle);
  const fixed = compose(reviewers.map(() => "")).length + reviewers.length * (notice.length + 1);
  const available = Math.max(0, MESSAGE_LIMIT - fixed);
  const total = reviewers.reduce((sum, section) => sum + section.output.length, 0);
  const outputs = reviewers.map((section) => {
    const keep = Math.floor((section.output.length / total) * available);
    if (keep >= section.output.length) return section.output;
    return `${section.output.slice(0, keep).trimEnd()}\n${notice}`;
  });
  return compose(outputs);
}

export interface FindingsServiceDependencies {
  getRun(runId: string): { ok: true; run: RunState } | RpcFailure;
  getRunDetail(runId: string): { ok: true; detail: RunDetail } | RpcFailure;
  gateStatus(workspaceId: string): Promise<{ ok: true; gate: GateState | null } | RpcFailure>;
  repoLabel(run: RunState): Promise<string>;
  now(): Date;
}

/** Composes findings messages, sends them to agents, and remembers where each run's went. */
export class FindingsService {
  private readonly sent = new Map<string, SentFindings[]>();

  constructor(private readonly deps: FindingsServiceDependencies) {}

  async compose(runId: string, note: string | undefined): Promise<{ ok: true; text: string } | RpcFailure> {
    const run = this.deps.getRun(runId);
    if (!run.ok) return run;
    const detail = this.deps.getRunDetail(runId);
    if (!detail.ok) return detail;
    const gate = await this.deps.gateStatus(run.run.workspaceId).catch(() => undefined);
    const text = buildFindingsMessage({
      run: run.run,
      detail: detail.detail,
      repoLabel: await this.deps.repoLabel(run.run),
      gate: gate?.ok ? gate.gate : undefined,
      ...(note ? { note } : {}),
    });
    return { ok: true, text };
  }

  /**
   * Sends to an agent. A working agent would have its turn interrupted, so that needs
   * `interrupt`; without it the send fails with `agent_busy` and nothing is sent.
   */
  async send(
    paseo: PaseoApi,
    input: { runId: string; agentId: string; note?: string; interrupt?: boolean },
  ): Promise<{ ok: true; agentId: string; sentAt: string } | RpcFailure> {
    const run = this.deps.getRun(input.runId);
    if (!run.ok) return run;
    if (run.run.phase !== "done") return rpcFailure("invalid_input", "Only a finished review has findings to send.");

    const agent = paseo.agents.ref(input.agentId);
    const snapshot = await agent.refresh().catch(() => null);
    if (!snapshot || snapshot.agent.status === "closed" || snapshot.agent.archivedAt) {
      return rpcFailure("agent_not_found", "That agent is no longer available.");
    }
    const title = snapshot.agent.title?.trim() || "The agent";
    if (snapshot.agent.status === "running" && !input.interrupt) {
      return rpcFailure("agent_busy", `${title} is working. Sending interrupts its turn.`);
    }

    const message = await this.compose(input.runId, input.note);
    if (!message.ok) return message;
    await agent.send(message.text, input.interrupt ? { activeTurnBehavior: "interrupt" } : {});

    const sentAt = this.deps.now().toISOString();
    const entry: SentFindings = {
      agentId: input.agentId,
      ...(snapshot.agent.title?.trim() ? { agentTitle: snapshot.agent.title.trim() } : {}),
      at: sentAt,
    };
    this.sent.set(input.runId, [...(this.sent.get(input.runId) ?? []), entry].slice(-10));
    return { ok: true, agentId: input.agentId, sentAt };
  }

  sentFor(runIds: readonly string[]): Record<string, SentFindings[]> {
    const result: Record<string, SentFindings[]> = {};
    for (const runId of runIds) {
      const entries = this.sent.get(runId);
      if (entries) result[runId] = entries;
    }
    return result;
  }
}
