// Synthetic runs for the UI and server tests. Everything here is made up.
import type { Reviewer, RunState } from "../../shared/run-state";

export const T0 = Date.parse("2026-03-04T10:00:00.000Z");
export const iso = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

export function reviewer(overrides: Partial<Reviewer> = {}): Reviewer {
  return {
    key: "claude-code:claude-model-a",
    agent: "claude-code",
    model: "claude-model-a",
    status: "running",
    pid: 4101,
    startedAt: iso(1_000),
    ...overrides,
  };
}

export function run(overrides: Partial<RunState> = {}): RunState {
  return {
    id: "run-0001",
    workspaceId: "ws-example",
    repoKey: "/tmp/example-repo",
    cwd: "/tmp/example-repo",
    command: ["entire", "review", "--profile", "review"],
    origin: "plugin",
    phase: "reviewing",
    createdAt: iso(0),
    startedAt: iso(0),
    updatedAt: iso(5_000),
    startingAgentId: "agent-implementer",
    checks: [],
    reviewers: [
      reviewer({ activity: { summary: "Bash: npm test", updatedAt: iso(4_000), turns: 6, inputTokens: 180_000, outputTokens: 2_000 } }),
      reviewer({ key: "codex:codex-model-b", agent: "codex", model: "codex-model-b", pid: 4102, status: "finished", endedAt: iso(41_000) }),
    ],
    stderrNotes: [],
    problems: [],
    ...overrides,
  };
}

export function doneRun(overrides: Partial<RunState> = {}): RunState {
  return run({
    phase: "done",
    endedAt: iso(108_000),
    verdict: "approve-with-nits",
    judgeSummary: "Small, focused change. One low finding about an off-by-one.",
    judge: { agent: "claude-code", model: "claude-model-judge", startedAt: iso(90_000), endedAt: iso(105_000) },
    findingsHandle: "20260304T100000",
    findings: { total: 1, bySeverity: { low: 1 } },
    exitCode: 0,
    reviewers: [
      reviewer({ status: "succeeded", verdict: "approve-with-nits", endedAt: iso(72_000), inManifest: true, findings: { total: 1, bySeverity: { low: 1 } } }),
      reviewer({ key: "codex:codex-model-b", agent: "codex", model: "codex-model-b", pid: 4102, status: "succeeded", verdict: "approve", endedAt: iso(41_000), inManifest: true, findings: { total: 0, bySeverity: {} } }),
    ],
    ...overrides,
  });
}
