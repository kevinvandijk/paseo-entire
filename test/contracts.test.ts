import { describe, expect, it } from "vitest";
import {
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  listRunsRpc,
  resolveRepoRpc,
  rpcFailure,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "../shared/rpc";
import { type RunStateInput, isTerminalPhase, runPhaseSchema, runStateSchema } from "../shared/run-state";

/** What crosses the wire: JSON text, parsed again on the other side. */
function overTheWire<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value));
}

const minimalRun: RunStateInput = {
  id: "run-0001",
  workspaceId: "ws-example",
  repoKey: "/tmp/example-repo",
  cwd: "/tmp/example-repo",
  command: ["entire", "review", "--profile", "quick"],
  origin: "plugin",
  phase: "checking",
  createdAt: "2026-01-02T03:04:05.000Z",
  updatedAt: "2026-01-02T03:04:05.000Z",
};

const fullRun: RunStateInput = {
  ...minimalRun,
  id: "run-0002",
  cwd: "/tmp/example-repo-feature",
  command: ["scripts/review-gate", "run"],
  phase: "done",
  startedAt: "2026-01-02T03:04:06.000Z",
  endedAt: "2026-01-02T03:05:30.500+01:00",
  startingAgentId: "agent-implementer",
  extraPrompt: "Focus on the parser.",
  pid: 4242,
  subStep: "Running scripts/review-gate status",
  stopRequested: false,
  scope: { branch: "feature/parser", base: "0123abc", commits: 1, filesChanged: 2, uncommitted: 0 },
  checks: [
    { id: "entire", level: "ok", title: "Entire 9.9.9", detail: "/opt/tools/bin/entire" },
    {
      id: "codex-trust-missing",
      level: "warning",
      title: "Codex hook trust is not saved",
      detail: "Run codex once in this repo and accept the prompts.",
      command: "cd '/tmp/example-repo' && codex",
    },
    { id: "entire-missing", level: "blocker", title: "Entire not found", action: "install-entire" },
  ],
  reviewers: [
    {
      key: "claude-code:model-a",
      agent: "claude-code",
      model: "model-a",
      label: "claude-code:model-a",
      status: "succeeded",
      sessionId: "00000000-0000-4000-8000-000000000001",
      pid: 4243,
      verdict: "approve-with-nits",
      startedAt: "2026-01-02T03:04:07.000Z",
      endedAt: "2026-01-02T03:05:00.000Z",
      activity: {
        summary: "Read src/index.ts",
        updatedAt: "2026-01-02T03:04:50.000Z",
        turns: 7,
        toolCalls: 12,
        inputTokens: 1000,
        outputTokens: 200,
      },
      inManifest: true,
      findings: { total: 1, bySeverity: { low: 1 } },
    },
    { key: "codex:model-b", agent: "codex", model: "model-b", status: "finished", inManifest: false },
  ],
  reviewerCounts: { done: 2, succeeded: 2, failed: 0, cancelled: 0 },
  judge: {
    agent: "claude-code",
    model: "model-c",
    startedAt: "2026-01-02T03:05:20.000Z",
    endedAt: "2026-01-02T03:05:29.000Z",
  },
  verdict: "approve",
  judgeSummary: "Both reviewers approve. One low finding.",
  findingsHandle: "20260102T030406",
  findings: { total: 1, bySeverity: { low: 1 } },
  stderrNotes: ["Note: a profile field is configured but not applied."],
  outputTail: "Review complete.\n",
  gate: {
    state: "ok",
    json: { round: 1, complete: false, problems: [], reviewers: [{ slot: "a", status: "missing" }] },
    checkedAt: "2026-01-02T03:05:31.000Z",
    exitCode: 1,
    roundRunning: false,
  },
  problems: [
    {
      code: "reviewer-unrecorded",
      severity: "warning",
      title: "Codex · model-b ran, but Entire did not record it",
      detail: "Run codex once in this repo and accept the prompts, then start a new review.",
      command: "cd '/tmp/example-repo' && codex",
      reviewerKey: "codex:model-b",
    },
    {
      code: "checkout-changed",
      severity: "warning",
      title: "The checkout changed during the review",
      paths: ["src/parser.ts"],
    },
  ],
  exitCode: 1,
};

describe("run state", () => {
  it("fills defaults for a new run", () => {
    expect(runStateSchema.parse(minimalRun)).toEqual({
      ...minimalRun,
      checks: [],
      reviewers: [],
      stderrNotes: [],
      problems: [],
    });
  });

  it("round-trips a complete run through JSON", () => {
    const parsed = runStateSchema.parse(fullRun);
    expect(parsed).toEqual(fullRun);
    expect(runStateSchema.parse(overTheWire(parsed))).toEqual(parsed);
  });

  it("accepts every phase and knows which are final", () => {
    for (const phase of runPhaseSchema.options) {
      expect(runStateSchema.safeParse({ ...minimalRun, phase }).success).toBe(true);
    }
    expect(runPhaseSchema.options.filter(isTerminalPhase)).toEqual(["done", "failed", "stopped"]);
    expect(runPhaseSchema.options).toContain("stopping");
  });

  it("rejects invalid values", () => {
    expect(runStateSchema.safeParse({ ...minimalRun, phase: "paused" }).success).toBe(false);
    expect(runStateSchema.safeParse({ ...minimalRun, origin: "agent" }).success).toBe(false);
    expect(runStateSchema.safeParse({ ...minimalRun, createdAt: "yesterday" }).success).toBe(false);
    expect(
      runStateSchema.safeParse({
        ...minimalRun,
        reviewers: [{ key: "a", agent: "codex", status: "thinking" }],
      }).success,
    ).toBe(false);
    expect(runStateSchema.safeParse({ ...minimalRun, exitCode: 1.5 }).success).toBe(false);
    expect(
      runStateSchema.safeParse({ ...minimalRun, checks: [{ id: "x", level: "fatal", title: "x" }] }).success,
    ).toBe(false);
    expect(
      runStateSchema.safeParse({
        ...minimalRun,
        problems: [{ code: "x", severity: "warning", title: "x", paths: Array(51).fill("a") }],
      }).success,
    ).toBe(false);
    expect(runStateSchema.safeParse({ ...minimalRun, gate: { state: "weird" } }).success).toBe(false);
  });

  it("allows an unknown exit code", () => {
    expect(runStateSchema.parse({ ...minimalRun, exitCode: null }).exitCode).toBeNull();
  });
});

describe("RPC contracts", () => {
  it("have distinct, valid names", () => {
    const names = [
      resolveRepoRpc,
      gateStatusRpc,
      getRunDetailRpc,
      runChecksRpc,
      startReviewRpc,
      stopReviewRpc,
      listRunsRpc,
      getRunRpc,
      sendFindingsRpc,
    ].map((contract) => contract.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(/^[a-z][a-z0-9._-]*$/);
  });

  it("round-trip inputs", () => {
    const inputs: [{ input: { parse(value: unknown): unknown } }, unknown][] = [
      [resolveRepoRpc, { workspaceId: "ws-example" }],
      [resolveRepoRpc, { path: "/tmp/example-repo" }],
      [runChecksRpc, { workspaceId: "ws-example" }],
      [runChecksRpc, { workspaceId: "ws-example", refresh: true }],
      [gateStatusRpc, { workspaceId: "ws-example", refresh: false }],
      [getRunDetailRpc, { runId: "run-0001" }],
      [startReviewRpc, { workspaceId: "ws-example" }],
      [
        startReviewRpc,
        { workspaceId: "ws-example", startingAgentId: "agent-1", extraPrompt: "Check $HOME; rm -rf /" },
      ],
      [stopReviewRpc, { runId: "run-0001" }],
      [listRunsRpc, { workspaceId: "ws-example" }],
      [getRunRpc, { runId: "run-0001" }],
      [sendFindingsRpc, { runId: "run-0001", agentId: "agent-implementer", note: "Please fix." }],
    ];
    for (const [contract, input] of inputs) {
      expect(contract.input.parse(overTheWire(input))).toEqual(input);
    }
  });

  it("reject invalid inputs", () => {
    expect(resolveRepoRpc.input.safeParse({ path: "example-repo" }).success).toBe(false);
    expect(resolveRepoRpc.input.safeParse({}).success).toBe(false);
    expect(startReviewRpc.input.safeParse({ workspaceId: "" }).success).toBe(false);
    expect(
      startReviewRpc.input.safeParse({ workspaceId: "ws", extraPrompt: "x".repeat(20_001) }).success,
    ).toBe(false);
    expect(sendFindingsRpc.input.safeParse({ runId: "run-0001" }).success).toBe(false);
  });

  it("round-trip success outputs", () => {
    const outputs: [{ output: { parse(value: unknown): unknown } }, unknown][] = [
      [
        resolveRepoRpc,
        {
          ok: true,
          repo: {
            key: "/tmp/example-repo",
            toplevel: "/tmp/example-repo-feature",
            gitDir: "/tmp/example-repo/.git/worktrees/example-repo-feature",
            commonDir: "/tmp/example-repo/.git",
            isWorktree: true,
          },
        },
      ],
      [
        runChecksRpc,
        {
          ok: true,
          checks: runStateSchema.parse(fullRun).checks,
          entireVersion: "9.9.9",
          checkedAt: "2026-01-02T03:04:05.000Z",
        },
      ],
      [runChecksRpc, { ok: true, checks: [], checkedAt: "2026-01-02T03:04:05.000Z" }],
      [
        getRunDetailRpc,
        {
          ok: true,
          detail: {
            reviewerOutputs: { "claude-code:model-a": "**Verdict:** approve" },
            judgeText: "approve",
            changedPaths: ["src/parser.ts"],
          },
        },
      ],
      [gateStatusRpc, { ok: true, gate: null }],
      [gateStatusRpc, { ok: true, gate: runStateSchema.parse(fullRun).gate }],
      [startReviewRpc, { ok: true, run: runStateSchema.parse(minimalRun) }],
      [stopReviewRpc, { ok: true, run: runStateSchema.parse({ ...minimalRun, phase: "stopped" }) }],
      [listRunsRpc, { ok: true, runs: [runStateSchema.parse(fullRun), runStateSchema.parse(minimalRun)] }],
      [getRunRpc, { ok: true, run: runStateSchema.parse(fullRun) }],
      [sendFindingsRpc, { ok: true, agentId: "agent-implementer", sentAt: "2026-01-02T03:04:30.000Z" }],
    ];
    for (const [contract, output] of outputs) {
      expect(contract.output.parse(overTheWire(output))).toEqual(output);
    }
  });

  it("round-trip failures on every contract", () => {
    const failure = rpcFailure("not_implemented", "Starting a review is not implemented yet.");
    expect(failure).toEqual({
      ok: false,
      error: { code: "not_implemented", message: "Starting a review is not implemented yet." },
    });
    for (const contract of [
      resolveRepoRpc,
      gateStatusRpc,
      getRunDetailRpc,
      runChecksRpc,
      startReviewRpc,
      stopReviewRpc,
      listRunsRpc,
      getRunRpc,
      sendFindingsRpc,
    ]) {
      expect(contract.output.parse(overTheWire(failure))).toEqual(failure);
    }
  });

  it("reject malformed outputs", () => {
    expect(startReviewRpc.output.safeParse({ ok: true }).success).toBe(false);
    expect(startReviewRpc.output.safeParse({ ok: false, error: { code: "oops", message: "" } }).success).toBe(
      false,
    );
    expect(listRunsRpc.output.safeParse({ ok: true, runs: [{ id: "x" }] }).success).toBe(false);
  });
});
