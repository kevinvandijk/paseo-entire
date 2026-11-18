import { describe, expect, it } from "vitest";
import type { RunState } from "../../shared/run-state";
import { applyManifest, applyObservedProcesses, nextPhase, reviewerKey, reviewerName } from "../../server/engine/run-model";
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
});
