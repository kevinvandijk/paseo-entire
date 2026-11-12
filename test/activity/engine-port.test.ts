import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createActivityTracker } from "../../server/activity";
import type { ActivityTrackerFactory, ReviewerProcessInfo } from "../../server/engine/activity-port";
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
