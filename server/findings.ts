import { gateMessageLines } from "../shared/gate-summary";
import { type RpcFailure, type RunDetail, rpcFailure } from "../shared/rpc";
import { agentLabel, findingsCommand, judgeSummaryText, reviewerLabel, verdictDisplay } from "../shared/review-format";
import type { GateState, RunState } from "../shared/run-state";
import type { SentFindings } from "../shared/panel";
import { type SendConsent, canSteer, decideSend } from "../shared/send-consent";
import type { PaseoApi } from "./workspaces";

/** Messages longer than this shorten each reviewer output in proportion. */
export const MESSAGE_LIMIT = 20_000;

export interface FindingsMessageInput {
  run: RunState;
  detail: RunDetail;
  repoLabel: string;
  gate?: GateState | null;
  /**
   * `run`: the status the run recorded when it ended. `current`: the gate's status now, which may
   * be newer than the run, so the message says when it was checked.
   */
  gateSource?: "run" | "current";
  note?: string;
  /** Formats the run's time; defaults to the daemon's locale and time zone. */
  formatTime?: (iso: string) => string;
}

/** Budgets per section, so no one section can crowd out the reviewers' findings. */
export const SECTION_LIMITS = { note: 4_000, judge: 4_000, line: 500, problems: 10 } as const;

function defaultTime(iso: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(
    new Date(iso),
  );
}

/** At most this long, so the notice can never eat the message it marks as shortened. */
export const MAX_NOTICE_LENGTH = 200;

function shortenNotice(handle: string | undefined): string {
  const notice = handle ? `[Shortened. Full text: ${findingsCommand(handle)}]` : "[Shortened.]";
  return notice.length <= MAX_NOTICE_LENGTH ? notice : "[Shortened.]";
}

function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 2).trimEnd()} …`;
}

/**
 * The message "Send findings to agent" sends: plain Markdown, reviewer text verbatim, plugin
 * lines in English. Sections without data are left out. Every section has a budget, reviewer
 * outputs share what is left, and the whole message never exceeds `MESSAGE_LIMIT`.
 */
export function buildFindingsMessage(input: FindingsMessageInput): string {
  const { run, detail } = input;
  const formatTime = input.formatTime ?? defaultTime;
  const notice = shortenNotice(run.findingsHandle);

  const head: string[] = [];
  const scope = run.scope ? `, ${run.scope.branch} vs ${run.scope.base}` : "";
  const when = run.startedAt ?? run.createdAt;
  head.push(capText(`Entire review of ${input.repoLabel}${scope} (${formatTime(when)})`, SECTION_LIMITS.line));
  head.push(`Verdict: ${capText(verdictDisplay(run.verdict).value, SECTION_LIMITS.line)}`);
  const judgeRaw = detail.judgeText ?? run.judgeSummary;
  const judgeText = judgeRaw ? judgeSummaryText(judgeRaw) : "";
  if (judgeText) {
    const judge = run.judge ? agentLabel(run.judge.agent, run.judge.model) : "";
    head.push(capText(`Judge${judge ? ` (${judge})` : ""}: ${judgeText.trim()}`, SECTION_LIMITS.judge));
  }

  const reviewers = run.reviewers
    .map((reviewer) => ({
      title: capText(`## ${reviewerLabel(reviewer)}: ${verdictDisplay(reviewer.verdict).value}`, SECTION_LIMITS.line),
      output: (detail.reviewerOutputs[reviewer.key] ?? "").trim(),
    }))
    .filter((section) => section.output.length > 0);

  const tail: string[][] = [];
  if (input.gate?.json !== undefined) {
    const checked = input.gateSource === "current" && input.gate.checkedAt ? formatTime(input.gate.checkedAt) : undefined;
    const heading = input.gateSource === "current" ? `Current gate status${checked ? ` (checked ${checked})` : ""}` : "Gate status";
    const gate = gateMessageLines(input.gate.json, heading).map((line) => capText(line, SECTION_LIMITS.line));
    if (gate.length > 0) tail.push(gate);
  }
  if (run.problems.length > 0) {
    const listed = run.problems.slice(0, SECTION_LIMITS.problems).map((problem) => {
      const paths =
        problem.paths && problem.paths.length > 0
          ? `: ${problem.paths.slice(0, 10).join(", ")}${problem.paths.length > 10 ? `, and ${problem.paths.length - 10} more` : ""}`
          : "";
      return capText(`- ${problem.title}${paths}`, SECTION_LIMITS.line);
    });
    const more = run.problems.length - listed.length;
    tail.push(["Problems noticed by Entire Reviews:", ...listed, ...(more > 0 ? [`- and ${more} more`] : [])]);
  }
  if (run.findingsHandle) tail.push([capText(`Full findings: ${findingsCommand(run.findingsHandle)}`, SECTION_LIMITS.line)]);

  const note = input.note?.trim() ? capText(input.note.trim(), SECTION_LIMITS.note) : undefined;
  const compose = (outputs: string[]) =>
    [
      ...(note ? [note] : []),
      head.join("\n"),
      ...reviewers.map((section, index) => `${section.title}\n${outputs[index]}`),
      ...tail.map((lines) => lines.join("\n")),
    ].join("\n\n");

  let message = compose(reviewers.map((section) => section.output));
  if (message.length > MESSAGE_LIMIT && reviewers.length > 0) {
    // Shorten every reviewer output by the same share, keeping the start of each.
    const fixed = compose(reviewers.map(() => "")).length + reviewers.length * (notice.length + 1);
    const available = Math.max(0, MESSAGE_LIMIT - fixed);
    const total = reviewers.reduce((sum, section) => sum + section.output.length, 0);
    message = compose(
      reviewers.map((section) => {
        const keep = Math.floor((section.output.length / total) * available);
        if (keep >= section.output.length) return section.output;
        return `${section.output.slice(0, keep).trimEnd()}\n${notice}`;
      }),
    );
  }
  // A hard limit, whatever the sections hold (many reviewers, long titles).
  if (message.length > MESSAGE_LIMIT) {
    message = `${message.slice(0, Math.max(0, MESSAGE_LIMIT - notice.length - 1)).trimEnd()}\n${notice}`;
  }
  return message;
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
    // The status the run recorded when it ended; else today's, labelled with when it was checked.
    let gate: GateState | null | undefined = run.run.gate?.json !== undefined ? run.run.gate : undefined;
    const gateSource = gate ? "run" : "current";
    if (!gate) {
      const current = await this.deps.gateStatus(run.run.workspaceId).catch(() => undefined);
      gate = current?.ok ? current.gate : undefined;
    }
    const text = buildFindingsMessage({
      run: run.run,
      detail: detail.detail,
      repoLabel: await this.deps.repoLabel(run.run),
      gate,
      gateSource,
      ...(note ? { note } : {}),
    });
    return { ok: true, text };
  }

  /**
   * Sends to an agent, under the rules in `send-consent.ts`: without consent only to an idle
   * agent whose provider can steer (a race then steers, never replaces); a provider that cannot
   * steer needs `may-interrupt`; a working agent needs `interrupt`. The message is composed
   * before the agent's status is read, so the read is as close to the send as possible.
   */
  async send(
    paseo: PaseoApi,
    input: { runId: string; agentId: string; note?: string; consent?: SendConsent },
  ): Promise<{ ok: true; agentId: string; sentAt: string } | RpcFailure> {
    const run = this.deps.getRun(input.runId);
    if (!run.ok) return run;
    if (run.run.phase !== "done") return rpcFailure("invalid_input", "Only a finished review has findings to send.");

    const message = await this.compose(input.runId, input.note);
    if (!message.ok) return message;

    const agent = paseo.agents.ref(input.agentId);
    let snapshot: Awaited<ReturnType<typeof agent.refresh>>;
    try {
      snapshot = await agent.refresh();
    } catch (error) {
      // Paseo could not answer: the agent may well still be there, so do not call it gone.
      console.error("Reading an agent's status before sending findings failed", error);
      return rpcFailure("internal", "Paseo did not report the agent's status. Try again.");
    }
    // Paseo answers `null` for an agent it does not know.
    if (!snapshot || snapshot.agent.status === "closed" || snapshot.agent.archivedAt) {
      return rpcFailure("agent_not_found", "That agent is no longer available.");
    }
    const title = snapshot.agent.title?.trim() || "The agent";
    const decision = decideSend(
      { working: snapshot.agent.status === "running", canSteer: canSteer(snapshot.agent.capabilities) },
      input.consent,
    );
    if (decision.kind === "busy") return rpcFailure("agent_busy", `${title} is working. Sending interrupts its turn.`);
    if (decision.kind === "confirm") {
      return rpcFailure("confirmation_required", `Sending may interrupt ${title} if it starts working. Confirm to send.`);
    }
    await agent.send(message.text, { activeTurnBehavior: decision.behavior });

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
