import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createActivityTracker } from "../../server/activity";
import { type ActivityTrackerFactory, type ReviewerProcessInfo, applyActivityResult } from "../../server/engine/activity-port";
import { COMMIT, RUN_START, at, codexStart, createSandbox, rolloutPath, writeJsonl, type Sandbox } from "./fixtures";

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox();
});
afterEach(() => sandbox.cleanup());

describe("the activity tracker behind the engine's port", () => {
  it("fits the engine's factory type and follows reviewers the engine reports later", async () => {
    // The engine passes its own option shape; the real tracker must accept it unchanged.
    const factory: ActivityTrackerFactory = (options) =>
      createActivityTracker({ ...options, homeDir: sandbox.home, entireSessionList: false, now: () => RUN_START + 5_000 });
    const reviewers: ReviewerProcessInfo[] = [];
    const tracker = factory({
      checkout: sandbox.checkout,
      gitCommonDir: sandbox.commonDir,
      runStartedAt: at(0),
      reviewers: () => reviewers,
      headCommit: COMMIT,
    });
    expect((await tracker.poll()).size).toBe(0);

    writeJsonl(rolloutPath(sandbox.codexHome, RUN_START + 1_100, "codex-port"), codexStart({ threadId: "codex-port", cwd: sandbox.checkout, offsetMs: 1_100 }));
    reviewers.push({ key: "codex:codex-model-a", agent: "codex", pid: 5002, descendantPids: [5003], startedAt: at(100), model: "codex-model-a" });
    const result = (await tracker.poll()).get("codex:codex-model-a");
    expect(result).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-port" });
    expect(result?.activity?.summary).toBe("Starting");
    tracker.close();
  });
});

describe("merging tracker results into reviewers", () => {
  const activity = { summary: "Thinking", updatedAt: at(1_000) };

  it("follows the tracker's evidence for ids it set", () => {
    const ids = new Map<string, string>();
    const reviewer: { key: string; sessionId?: string; activity?: typeof activity; model?: string } = { key: "codex:m" };
    applyActivityResult(reviewer, { linkedBy: "heuristic", sessionId: "s1", activity, model: "m-1" }, ids);
    expect(reviewer).toEqual({ key: "codex:m", sessionId: "s1", activity, model: "m-1" });
    applyActivityResult(reviewer, { linkedBy: "entire-session", sessionId: "s2", activity }, ids);
    expect(reviewer.sessionId).toBe("s2");
    applyActivityResult(reviewer, { linkedBy: "none" }, ids);
    expect(reviewer).toEqual({ key: "codex:m", model: "m-1" });
    expect(ids.size).toBe(0);
  });

  it("stops following the tracker once ownership moved to Entire's records, even for the same id", () => {
    const ids = new Map<string, string>();
    const reviewer: { key: string; sessionId?: string } = { key: "codex:m" };
    applyActivityResult(reviewer, { linkedBy: "heuristic", sessionId: "s1" }, ids);
    expect(ids.get("codex:m")).toBe("s1");
    // The engine applies the manifest, which names the same session, and takes ownership.
    ids.delete("codex:m");
    applyActivityResult(reviewer, { linkedBy: "none" }, ids);
    expect(reviewer.sessionId).toBe("s1");
    applyActivityResult(reviewer, { linkedBy: "heuristic", sessionId: "s2" }, ids);
    expect(reviewer.sessionId).toBe("s1");
  });

  it("never replaces or clears a session id from Entire's records", () => {
    const ids = new Map<string, string>();
    const reviewer = { key: "codex:m", sessionId: "from-manifest" };
    applyActivityResult(reviewer, { linkedBy: "heuristic", sessionId: "other", activity }, ids);
    expect(reviewer.sessionId).toBe("from-manifest");
    applyActivityResult(reviewer, { linkedBy: "none" }, ids);
    expect(reviewer.sessionId).toBe("from-manifest");
  });
});
