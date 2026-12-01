import { describe, expect, it } from "vitest";
import type { RunState } from "../../shared/run-state";
import { ReviewOutputParser } from "../../server/engine/output";
import {
  applyManifest,
  applyObservedProcesses,
  applyOutput,
  nextPhase,
  postRunProblems,
  reviewerKey,
  reviewerName,
} from "../../server/engine/run-model";
import { CHECKOUT } from "../fixtures/entire";

const NOW = "2026-01-02T03:05:00.000Z";

function emptyRun(): RunState {
  return {
    id: "run-1",
    workspaceId: "ws-example",
    repoKey: CHECKOUT,
    cwd: CHECKOUT,
    command: ["entire", "review", "--profile", "quick"],
    origin: "plugin",
    phase: "starting",
    createdAt: NOW,
    updatedAt: NOW,
    checks: [],
    reviewers: [],
    stderrNotes: [],
    problems: [],
  };
}

const none = { launched: false, reviewersSeen: false, judging: false, entireDone: false };

describe("nextPhase", () => {
  it("moves forward only", () => {
    expect(nextPhase("checking", { ...none, launched: true })).toBe("starting");
    expect(nextPhase("starting", { ...none, launched: true, reviewersSeen: true })).toBe("reviewing");
    expect(nextPhase("reviewing", { ...none, reviewersSeen: true, judging: true })).toBe("judging");
    expect(nextPhase("judging", { ...none, reviewersSeen: true })).toBe("judging");
    expect(nextPhase("judging", { ...none, entireDone: true })).toBe("finishing");
  });

  it("keeps stopping and final phases", () => {
    expect(nextPhase("stopping", { ...none, judging: true, entireDone: true })).toBe("stopping");
    expect(nextPhase("done", { ...none, launched: true })).toBe("done");
  });
});

describe("reviewers", () => {
  it("get unique keys for repeated slots", () => {
    expect(reviewerKey("codex", "m", new Set())).toBe("codex:m");
    expect(reviewerKey("codex", "m", new Set(["codex:m", "codex:m#2"]))).toBe("codex:m#3");
    expect(reviewerKey("codex", undefined, new Set())).toBe("codex:default");
    expect(reviewerName({ agent: "claude-code", model: "model-a" })).toBe("Claude Code · model-a");
    expect(reviewerName({ agent: "local" })).toBe("local");
  });

  it("follow processes, including two of the same slot", () => {
    const state = emptyRun();
    const process = (pid: number) => ({ pid, startedAtMs: Date.parse(NOW), agent: "codex", model: "m", descendantPids: [pid] });
    applyObservedProcesses(state, { reviewers: [process(1), process(2)] }, NOW);
    expect(state.reviewers.map((reviewer) => [reviewer.key, reviewer.status])).toEqual([
      ["codex:m", "running"],
      ["codex:m#2", "running"],
    ]);
    applyObservedProcesses(state, { reviewers: [process(2)] }, "2026-01-02T03:06:00.000Z");
    expect(state.reviewers[0]).toMatchObject({ status: "finished", endedAt: "2026-01-02T03:06:00.000Z" });
  });

  it("are added from the manifest when no process was seen", () => {
    const state = emptyRun();
    applyManifest(state, {
      file: "/tmp/m.json",
      stamp: "20260102T030405",
      stampMs: 0,
      manifest: {
        version: 1,
        sources: [
          { agent: "claude-code", label: "claude-code:a  (claude-code, model a)", status: "failed", output: "- [high] x.ts:1: broken" },
        ],
      },
    }, NOW);
    expect(state.reviewers).toEqual([
      expect.objectContaining({
        key: "claude-code:a",
        label: "claude-code:a",
        status: "failed",
        inManifest: true,
        findings: { total: 1, bySeverity: { high: 1 } },
      }),
    ]);
    expect(state.findingsHandle).toBe("20260102T030405");
    expect(state.findings).toEqual({ total: 1, bySeverity: { high: 1 } });
  });

  it("matches exact models before a reviewer whose model is unknown", () => {
    const state = emptyRun();
    applyObservedProcesses(
      state,
      {
        reviewers: [
          { pid: 1, startedAtMs: Date.parse(NOW), agent: "codex", descendantPids: [1] },
          { pid: 2, startedAtMs: Date.parse(NOW), agent: "codex", model: "m", descendantPids: [2] },
        ],
      },
      NOW,
    );
    const parser = new ReviewOutputParser();
    for (const line of [
      "# codex:m  (codex, model m) review",
      "approve — fine",
      "# codex:n  (codex, model n) review",
      "reject — broken",
    ]) {
      parser.stdout(line);
    }
    applyOutput(state, parser, NOW);
    expect(state.reviewers.map((reviewer) => [reviewer.pid, reviewer.label, reviewer.verdict])).toEqual([
      [1, "codex:n", "reject"],
      [2, "codex:m", "approve"],
    ]);
  });

  it("treats a reused pid as a different reviewer", () => {
    const state = emptyRun();
    const at = (seconds: number) => Date.parse(NOW) + seconds * 1000;
    applyObservedProcesses(state, { reviewers: [{ pid: 7, startedAtMs: at(0), agent: "codex", model: "m", descendantPids: [7] }] }, NOW);
    applyObservedProcesses(state, { reviewers: [] }, NOW);
    applyObservedProcesses(state, { reviewers: [{ pid: 7, startedAtMs: at(30), agent: "codex", model: "m", descendantPids: [7] }] }, NOW);
    expect(state.reviewers.map((reviewer) => [reviewer.key, reviewer.status, reviewer.startedAt])).toEqual([
      ["codex:m", "finished", new Date(at(0)).toISOString()],
      ["codex:m#2", "running", new Date(at(30)).toISOString()],
    ]);
  });

  it("reports a checkout that could not be fully compared", () => {
    const problems = postRunProblems({
      state: emptyRun(),
      manifestExpected: false,
      manifestFound: false,
      checkoutChange: { changedPaths: [], incomplete: true },
    });
    expect(problems).toEqual([expect.objectContaining({ code: "checkout-unverified", severity: "info" })]);
  });
});
