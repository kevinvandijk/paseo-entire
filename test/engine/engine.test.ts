import { describe, expect, it } from "vitest";
import type { RunState } from "../../shared/run-state";
import { runStateSchema } from "../../shared/run-state";
import { entireSettingsSchema } from "../../shared/settings";
import type { ReviewEngine } from "../../server/engine/engine";
import { projectRun } from "../../server/timeline";
import {
  CHECKOUT,
  COMMON_DIR,
  MANIFEST_NAME,
  REVIEW_STDERR,
  REVIEW_STDOUT,
  manifestJson,
  sessionStateJson,
} from "../fixtures/entire";
import { FakeSystem, settle } from "./fake-system";

const MANIFESTS = `${COMMON_DIR}/entire-review/manifests`;
const CLAUDE = "/tmp/example-home/.local/bin/claude -p --output-format stream-json --model model-a";
const CODEX = "node /tmp/example-home/.npm/bin/codex exec --json --model model-b.1 -";
const JUDGE = "claude --print --output-format json --model model-c --setting-sources  --tools  --strict-mcp-config";

function isTerminal(phase: string): boolean {
  return phase === "done" || phase === "failed" || phase === "stopped";
}

async function run(engine: ReviewEngine, id: string): Promise<RunState> {
  const result = engine.getRun(id);
  if (!result.ok) throw new Error(result.error.message);
  // Everything the engine hands out must satisfy the contract.
  return runStateSchema.parse(result.run);
}

async function started(system: FakeSystem, engine: ReviewEngine, extraPrompt?: string): Promise<string> {
  const result = await engine.start({ workspaceId: "ws-example", startingAgentId: "agent-implementer", extraPrompt });
  if (!result.ok) throw new Error(result.error.message);
  expect(result.run.phase).toBe("checking");
  await settle(() => system.launches.length > 0);
  return result.run.id;
}

function commandMode(system: FakeSystem, extra: Record<string, unknown> = {}) {
  system.settings = entireSettingsSchema.parse({
    repos: {
      [CHECKOUT]: {
        mode: "command",
        command: ["scripts/review-gate", "run"],
        statusCommand: ["scripts/review-gate", "status"],
        ...extra,
      },
    },
  });
  system.executables.add("scripts/review-gate");
}

describe("a profile run from start to done", () => {
  it("launches, follows processes and output, and reads the manifest", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine, "Focus on the parser");
    const launch = system.lastLaunch;
    const pid = launch.pid as number;

    expect(launch.spec.argv).toEqual(["entire", "review", "--profile", "quick", "--prompt", "Focus on the parser"]);
    expect(launch.spec.cwd).toBe(CHECKOUT);
    expect(launch.spec.env.CLAUDECODE).toBeUndefined();
    expect(launch.spec.env.CLAUDE_CODE_SESSION_ID).toBeUndefined();
    let state = await run(engine, id);
    expect(state).toMatchObject({ phase: "starting", origin: "plugin", pid, startingAgentId: "agent-implementer" });
    expect(state.subStep).toBe("Waiting for Entire to start the reviewers");
    // The profile has a Codex reviewer and nothing in this fake system trusts its hooks.
    expect(state.checks.map((check) => [check.id, check.level])).toEqual([
      ["entire", "ok"],
      ["profile", "ok"],
      ["entire-status", "ok"],
      ["codex-trust-missing", "warning"],
    ]);

    // Reviewers start in parallel.
    system.process(pid, 1, "entire review --profile quick --prompt Focus on the parser");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.process(pid + 2, pid, CODEX, 4);
    system.process(pid + 3, pid + 2, "/tmp/example-home/.npm/codex-darwin-arm64/bin/codex exec --model model-b.1", 4);
    system.activity.set("codex:model-b.1", {
      linkedBy: "heuristic",
      sessionId: "00000000-0000-4000-8000-0000000000c1",
      activity: { summary: "Reading src/parser.ts", updatedAt: new Date(system.nowMs).toISOString(), turns: 2 },
    });
    await engine.tick();
    state = await run(engine, id);
    expect(state.phase).toBe("reviewing");
    expect(state.subStep).toBeUndefined();
    expect(state.reviewers.map((reviewer) => [reviewer.key, reviewer.status, reviewer.pid])).toEqual([
      ["claude-code:model-a", "running", pid + 1],
      ["codex:model-b.1", "running", pid + 2],
    ]);
    expect(state.reviewers[1]?.activity?.summary).toBe("Reading src/parser.ts");
    expect(state.reviewers[1]?.sessionId).toBe("00000000-0000-4000-8000-0000000000c1");

    // The tracker's session id follows its evidence: a revised link replaces it, a dropped link
    // clears it together with the activity.
    const linked = system.activity.get("codex:model-b.1")!;
    system.activity.set("codex:model-b.1", { ...linked, linkedBy: "entire-session", sessionId: "00000000-0000-4000-8000-0000000000c2" });
    await engine.tick();
    expect((await run(engine, id)).reviewers[1]?.sessionId).toBe("00000000-0000-4000-8000-0000000000c2");
    system.activity.set("codex:model-b.1", { linkedBy: "none" });
    await engine.tick();
    state = await run(engine, id);
    expect(state.reviewers[1]?.sessionId).toBeUndefined();
    expect(state.reviewers[1]?.activity).toBeUndefined();
    system.activity.set("codex:model-b.1", linked);
    await engine.tick();
    expect((await run(engine, id)).reviewers[1]?.sessionId).toBe("00000000-0000-4000-8000-0000000000c1");
    expect(system.trackers).toHaveLength(1);
    const tracker = system.trackers[0];
    expect(tracker).toMatchObject({ checkout: CHECKOUT, gitCommonDir: COMMON_DIR, headCommit: "0123456789abcdef" });
    const reviewers = typeof tracker?.reviewers === "function" ? tracker.reviewers() : tracker?.reviewers;
    expect(reviewers?.find((reviewer) => reviewer.agent === "codex")?.descendantPids).toEqual([pid + 2, pid + 3]);

    // The Claude reviewer finishes first, then the judge runs.
    system.kill(pid + 1);
    await engine.tick();
    expect((await run(engine, id)).reviewers[0]?.status).toBe("finished");
    system.kill(pid + 2);
    system.kill(pid + 3);
    system.process(pid + 4, pid, JUDGE, 1);
    await engine.tick();
    state = await run(engine, id);
    expect(state.phase).toBe("judging");
    expect(state.judge).toMatchObject({ agent: "claude-code", model: "model-c" });
    expect(system.trackers).toHaveLength(1);

    // Entire prints everything at the end, writes the manifest and exits 0.
    launch.print(REVIEW_STDOUT, REVIEW_STDERR);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.kill(pid + 4);
    system.kill(pid);
    launch.exit({ exitCode: 0 });
    await settle(() => engine.getRun(id).ok && (engine.getRun(id) as { run: RunState }).run.phase === "done");

    state = await run(engine, id);
    expect(state).toMatchObject({
      phase: "done",
      exitCode: 0,
      verdict: "approve",
      findingsHandle: "20260102T030405",
      reviewerCounts: { done: 2, succeeded: 2, failed: 0, cancelled: 0 },
      scope: { branch: "feature/parser", commits: 1, filesChanged: 2, uncommitted: 0 },
      findings: { total: 1, bySeverity: { low: 1 } },
      stderrNotes: REVIEW_STDERR,
    });
    expect(state.judge?.endedAt).toBeDefined();
    expect(state.reviewers.map((reviewer) => [reviewer.label, reviewer.status, reviewer.inManifest, reviewer.verdict])).toEqual([
      ["claude-code:model-a", "succeeded", true, "approve-with-nits"],
      ["codex:model-b-1", "succeeded", false, "approve"],
    ]);
    expect(state.reviewers[0]?.sessionId).toBe("00000000-0000-4000-8000-0000000000a1");
    expect(state.problems.map((problem) => problem.code)).toEqual(["reviewer-unrecorded"]);
    expect(state.problems[0]).toMatchObject({
      title: "Codex · model-b.1 ran, but Entire did not record it",
      command: `cd '${CHECKOUT}' && codex`,
      reviewerKey: "codex:model-b.1",
    });
    expect(state.subStep).toBeUndefined();
    expect(launch.disposed).toBe(true);
    expect(system.trackerClosed).toBe(1);

    const detail = engine.getRunDetail(id);
    expect(detail.ok && Object.keys(detail.detail.reviewerOutputs)).toEqual(["claude-code:model-a", "codex:model-b.1"]);
    expect(detail.ok && detail.detail.judgeText).toMatch(/^approve — Both reviewers approve/);
  });

  it("ignores a tracker reply that arrives after finalization began, and keeps the manifest's session id", async () => {
    const system = new FakeSystem();
    const replies: (() => Promise<Map<string, import("../../server/engine/activity-port").ReviewerActivityResult>>)[] = [];
    let pending: ((value: Map<string, import("../../server/engine/activity-port").ReviewerActivityResult>) => void) | undefined;
    const engine = system.engine({
      createActivityTracker: () => ({
        poll: () => (replies.shift() ?? (async () => new Map()))(),
        close: () => {},
      }),
    });
    const id = await started(system, engine);
    const launch = system.lastLaunch;
    const pid = launch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.process(pid + 2, pid, CODEX, 4);
    // The tracker links the Claude reviewer to the session the manifest will also name.
    const thinking = { summary: "Thinking", updatedAt: new Date(system.nowMs).toISOString() };
    replies.push(async () => new Map([["claude-code:model-a", { linkedBy: "heuristic" as const, sessionId: "00000000-0000-4000-8000-0000000000a1", activity: thinking }]]));
    await engine.tick();
    expect((await run(engine, id)).reviewers[0]?.sessionId).toBe("00000000-0000-4000-8000-0000000000a1");

    system.kill(pid + 1);
    system.kill(pid + 2);
    system.process(pid + 4, pid, JUDGE, 1);
    // The next poll hangs until after the run is finalized, then reports the link dropped.
    replies.push(() => new Promise((resolve) => (pending = resolve)));
    const inFlight = engine.tick();
    await settle(() => pending !== undefined);

    launch.print(REVIEW_STDOUT, REVIEW_STDERR);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.kill(pid + 4);
    system.kill(pid);
    launch.exit({ exitCode: 0 });
    await settle(() => engine.getRun(id).ok && (engine.getRun(id) as { run: RunState }).run.phase === "done");
    expect((await run(engine, id)).reviewers[0]?.sessionId).toBe("00000000-0000-4000-8000-0000000000a1");
    // Only now does the poll that was in flight answer.
    pending!(new Map([["claude-code:model-a", { linkedBy: "none" as const }]]));
    await inFlight;

    const state = await run(engine, id);
    // Neither the session id (owned by the manifest now) nor the activity changed.
    expect(state.reviewers[0]).toMatchObject({ inManifest: true, sessionId: "00000000-0000-4000-8000-0000000000a1", activity: thinking });
  });

  it("reports a checkout that changed during the review", async () => {
    const system = new FakeSystem();
    system.checkouts = [
      { head: "aaaaaaaaaaaaaaaa", entries: new Map([["src/a.ts", " M 1"]]), incomplete: false },
      { head: "bbbbbbbbbbbbbbbb", entries: new Map([["src/a.ts", " M 2"], ["src/new.ts", "?? 3"]]), incomplete: false },
    ];
    const engine = system.engine();
    const id = await started(system, engine);
    system.lastLaunch.print(REVIEW_STDOUT);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    const state = await run(engine, id);
    const problem = state.problems.find((entry) => entry.code === "checkout-changed");
    expect(problem).toMatchObject({
      title: "The checkout changed during the review",
      paths: ["src/a.ts", "src/new.ts"],
    });
    expect(problem?.detail).toMatch(/^2 files changed while the reviewers ran\..*HEAD moved from aaaaaaa to bbbbbbb\.$/);
    const detail = engine.getRunDetail(id);
    expect(detail.ok && detail.detail.changedPaths).toEqual(["src/a.ts", "src/new.ts"]);
  });
});

describe("starting a run", () => {
  it("rejects an extra prompt in command mode", async () => {
    const system = new FakeSystem();
    commandMode(system);
    const result = await system.engine().start({ workspaceId: "ws-example", extraPrompt: "Focus" });
    expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    expect(system.launches).toEqual([]);
  });

  it("needs repository settings and a known workspace", async () => {
    const system = new FakeSystem();
    system.settings = entireSettingsSchema.parse({});
    const engine = system.engine();
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "repo_not_configured" } });
    expect(await engine.start({ workspaceId: "ws-missing" })).toMatchObject({ ok: false, error: { code: "workspace_not_found" } });
    expect(await engine.runChecks("ws-example")).toMatchObject({ ok: false, error: { code: "repo_not_configured" } });
  });

  it("reports invalid settings", async () => {
    const system = new FakeSystem();
    const engine = system.engine({ readSettings: async () => ({ ok: false, error: "repos: bad" }) });
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "invalid_settings" } });
  });

  it("does not start when a check blocks", async () => {
    const system = new FakeSystem();
    system.executables.delete("entire");
    const engine = system.engine();
    const result = await engine.start({ workspaceId: "ws-example" });
    if (!result.ok) throw new Error(result.error.message);
    await settle(() => (engine.getRun(result.run.id) as { run: RunState }).run.phase === "failed");
    const state = await run(engine, result.run.id);
    expect(state.failure).toBe("The review did not start: Entire not found.");
    expect(state.checks[0]).toMatchObject({ id: "entire-missing", level: "blocker", action: "install-entire" });
    expect(system.launches).toEqual([]);
  });

  it("fails when the program does not start", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    system.lastLaunch.exit({ exitCode: null, startError: "spawn entire ENOENT" });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "failed");
    expect((await run(engine, id)).failure).toBe("Could not start entire: spawn entire ENOENT");
  });

  it("refuses a second run while one is active", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    await started(system, engine);
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "run_active" } });
  });
});

describe("command mode", () => {
  it("is done with a command-exit problem when Entire produced a result", async () => {
    const system = new FakeSystem();
    commandMode(system);
    system.on(
      (argv) => argv[1] === "status" && argv[0] === "scripts/review-gate",
      () => ({ exitCode: 1, stdout: '{"complete":false,"round":1}' }),
    );
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    expect(system.lastLaunch.spec.argv).toEqual(["scripts/review-gate", "run"]);
    expect((await run(engine, id)).subStep).toBe("Running scripts/review-gate run");

    system.process(pid, 1, "bun scripts/review-gate.ts run");
    system.process(pid + 1, pid, "entire review --profile quick --base 0123abc");
    system.process(pid + 2, pid + 1, CLAUDE);
    await engine.tick();
    expect((await run(engine, id)).phase).toBe("reviewing");

    // Entire is done but the gate still runs: finishing.
    system.kill(pid + 2);
    system.kill(pid + 1);
    await engine.tick();
    let state = await run(engine, id);
    expect(state.phase).toBe("finishing");
    expect(state.subStep).toBe("Waiting for scripts/review-gate run to finish");

    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson({ sources: [] });
    system.nowMs = Date.UTC(2026, 0, 2, 3, 4, 30);
    system.kill(pid);
    system.lastLaunch.exit({ exitCode: 1 });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    state = await run(engine, id);
    expect(state.problems.map((problem) => problem.code)).toEqual(["reviewer-unrecorded", "command-exit"]);
    expect(state.problems[1]?.title).toBe("scripts/review-gate run exited with code 1");
    expect(state.gate).toMatchObject({ state: "ok", json: { complete: false, round: 1 }, exitCode: 1 });
    expect(state.verdict).toBe("approve");
  });

  it("bounds manifests by the exact launch time, not Entire's whole-second start", async () => {
    const system = new FakeSystem();
    commandMode(system);
    system.on((argv) => argv[0] === "scripts/review-gate", () => ({ exitCode: 0, stdout: "{}" }));
    system.nowMs = Date.UTC(2026, 0, 2, 3, 4, 5, 500);
    // Written 50 ms before the gate was launched, in the same second Entire starts.
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson({ created_at: "2026-01-02T03:04:05.450Z" });
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "bun scripts/review-gate.ts run", 0);
    system.process(pid + 1, pid, "entire review --profile quick", 0);
    await engine.tick();
    system.kill(pid + 1);
    system.kill(pid);
    system.advance(30_000);
    system.lastLaunch.exit({ exitCode: 2 });
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("failed");
    expect(state.verdict).toBeUndefined();
  });

  it("never takes a manifest when no entire review process was seen in the run", async () => {
    const system = new FakeSystem();
    commandMode(system);
    system.on((argv) => argv[0] === "scripts/review-gate", () => ({ exitCode: 0, stdout: "{}" }));
    const engine = system.engine();
    const id = await started(system, engine);
    // Created during the run, for this checkout, but no Entire process ran in this run's tree.
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.lastLaunch.exit({ exitCode: 2 });
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("failed");
    expect(state.verdict).toBeUndefined();
  });

  it("does not inherit an earlier review's manifest when the command fails first", async () => {
    const system = new FakeSystem();
    commandMode(system);
    system.on((argv) => argv[0] === "scripts/review-gate", () => ({ exitCode: 0, stdout: "{}" }));
    // A manifest stamped one second before the launch.
    system.files[`${MANIFESTS}/20260102T030359-00000000-0000-4000-8000-0000000000a1.json`] = manifestJson({
      created_at: "2026-01-02T03:03:59.500Z",
    });
    const engine = system.engine();
    const id = await started(system, engine);
    system.advance(5_000);
    system.lastLaunch.exit({ exitCode: 2 });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "failed");
    const state = await run(engine, id);
    expect(state.verdict).toBeUndefined();
    expect(state.reviewers).toEqual([]);
    expect(state.failure).toMatch(/exited with code 2 before Entire produced a result/);
  });

  it("does not fall back to another manifest when Entire printed a handle", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    system.lastLaunch.print(REVIEW_STDOUT.map((line) => line.replace("20260102T030405", "20260102T030410")));
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    const state = await run(engine, id);
    expect(state.findingsHandle).toBe("20260102T030410");
    expect(state.reviewers.every((reviewer) => reviewer.inManifest === undefined)).toBe(true);
    expect(state.problems.map((problem) => problem.code)).toEqual(["manifest-missing"]);
  });

  it("fails when the command ends before Entire produced a result", async () => {
    const system = new FakeSystem();
    commandMode(system);
    system.on((argv) => argv[0] === "scripts/review-gate", () => ({ exitCode: 0, stdout: "{}" }));
    const engine = system.engine();
    const id = await started(system, engine);
    system.lastLaunch.print(["preflight failed: dirty tree"]);
    system.lastLaunch.exit({ exitCode: 2 });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "failed");
    const state = await run(engine, id);
    expect(state.failure).toBe("scripts/review-gate run exited with code 2 before Entire produced a result.");
    expect(state.outputTail).toContain("preflight failed");
    expect(state.problems).toEqual([]);
  });
});

describe("stopping", () => {
  it("stops a reviewing run and ends its process tree", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE);
    await engine.tick();

    const stopped = await engine.stop(id);
    expect(stopped).toMatchObject({ ok: true, run: { phase: "stopping", stopRequested: true, subStep: "Ending the reviewers and the judge" } });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    expect(system.signals).toContainEqual([-pid, "SIGTERM"]);
    expect(system.signals).toContainEqual([pid + 1, "SIGTERM"]);
    const state = await run(engine, id);
    expect(state.problems).toEqual([]);
    expect(await engine.stop(id)).toMatchObject({ ok: true, run: { phase: "stopped" } });
  });

  it("ends a command still finishing after Entire's result and keeps the result", async () => {
    const system = new FakeSystem();
    commandMode(system);
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "bun scripts/review-gate.ts run");
    system.process(pid + 1, pid, "entire review --profile quick");
    await engine.tick();
    system.kill(pid + 1);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    await engine.tick();
    expect((await run(engine, id)).phase).toBe("finishing");

    expect(await engine.stop(id)).toMatchObject({ ok: true, run: { phase: "stopping", subStep: "Ending scripts/review-gate run" } });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    const state = await run(engine, id);
    expect(state.problems.map((problem) => problem.code)).toEqual(["stopped-while-finishing"]);
    expect(state.problems[0]?.detail).toMatch(/^scripts\/review-gate run was stopped before it finished\./);
    // The status command does not run after a stop.
    expect(system.commands.some(({ argv }) => argv.join(" ") === "scripts/review-gate status")).toBe(false);
  });

  it("ends a slow status command and keeps Entire's result", async () => {
    const system = new FakeSystem();
    commandMode(system);
    let statusStarted = false;
    system.on(
      (argv) => argv.join(" ") === "scripts/review-gate status",
      (_argv, options) =>
        new Promise((resolve) => {
          statusStarted = true;
          options.signal?.addEventListener("abort", () => resolve({ exitCode: null, aborted: true }));
        }),
    );
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "bun scripts/review-gate.ts run");
    system.process(pid + 1, pid, "entire review --profile quick");
    await engine.tick();
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.kill(pid + 1);
    system.kill(pid);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => statusStarted);
    expect(await run(engine, id)).toMatchObject({ phase: "finishing", subStep: "Running scripts/review-gate status" });

    expect(await engine.stop(id)).toMatchObject({ ok: true, run: { phase: "stopping", subStep: "Ending the status command" } });
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    const state = await run(engine, id);
    expect(state.problems.map((problem) => problem.code)).toEqual(["stopped-while-finishing"]);
    expect(state.problems[0]?.detail).toMatch(/^The status command was stopped/);
    expect(state.gate?.state).toBeUndefined();
  });

  it("ends the judge as soon as the review command exits, while the status command still runs", async () => {
    const system = new FakeSystem();
    commandMode(system);
    let finishStatus: (() => void) | undefined;
    system.on(
      (argv) => argv.join(" ") === "scripts/review-gate status",
      () =>
        new Promise((resolve) => {
          finishStatus = () => resolve({ exitCode: 0, stdout: '{"state":"passed"}' });
        }),
    );
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "bun scripts/review-gate.ts run");
    system.process(pid + 1, pid, "entire review --profile quick");
    system.process(pid + 2, pid + 1, JUDGE, 1);
    await engine.tick();
    let state = await run(engine, id);
    expect(state.judge).toMatchObject({ agent: "claude-code", model: "model-c" });
    expect(state.judge?.endedAt).toBeUndefined();

    // The judge, Entire and the command all exit between two polls: no poll sees the judge gone.
    system.lastLaunch.print(REVIEW_STDOUT, REVIEW_STDERR);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(4_000);
    system.kill(pid + 2);
    system.kill(pid + 1);
    system.kill(pid);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => finishStatus !== undefined);
    state = await run(engine, id);
    expect(state).toMatchObject({ phase: "finishing", subStep: "Running scripts/review-gate status" });
    expect(state.judge?.endedAt).toBe(new Date(system.nowMs).toISOString());
    // The timeline row says the judge has finished while the run finishes.
    expect(projectRun(state, state.updatedAt).judge?.state).toBe("done");

    system.advance(10_000);
    finishStatus?.();
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    expect((await run(engine, id)).phase).toBe("done");
    // The end it got at the exit stays.
    expect((await run(engine, id)).judge?.endedAt).toBe(state.judge?.endedAt);
  });

  it("never signals a pid that now belongs to another process", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    await engine.tick();
    // The reviewer exits and an unrelated process gets its pid.
    system.kill(pid + 1);
    system.advance(2_000);
    system.process(pid + 1, 1, "/usr/bin/vim notes.txt", 0);
    await engine.stop(id);
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    expect(system.signals.filter(([target]) => target === pid + 1)).toEqual([]);
    expect(system.alive.has(pid + 1)).toBe(true);
  });

  it("stays stopping until every process is gone, escalating to SIGKILL", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.ignoresTerm.add(pid + 1);
    await engine.tick();
    system.holdSleeps = true;
    await engine.stop(id);
    // The root ended on SIGTERM; the reviewer ignores it.
    await settle(() => system.lastLaunch.hasExited());
    await settle();
    expect((await run(engine, id)).phase).toBe("stopping");
    expect(system.alive.has(pid + 1)).toBe(true);
    system.releaseSleeps();
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    expect(system.signals).toContainEqual([pid + 1, "SIGKILL"]);
    expect(system.alive.has(pid + 1)).toBe(false);
  });

  it("keeps the judge running after a Stop until the termination has ended it", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, JUDGE, 1);
    system.ignoresTerm.add(pid + 1);
    await engine.tick();
    expect(await run(engine, id)).toMatchObject({ phase: "judging", judge: { agent: "claude-code" } });
    system.holdSleeps = true;
    await engine.stop(id);
    // The root ended on SIGTERM, which the judge ignores: the root's exit does not end the judge.
    await settle(() => system.lastLaunch.hasExited());
    await settle();
    let state = await run(engine, id);
    expect(state.phase).toBe("stopping");
    expect(system.alive.has(pid + 1)).toBe(true);
    expect(state.judge?.endedAt).toBeUndefined();

    system.advance(3_000);
    system.releaseSleeps();
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    expect(system.signals).toContainEqual([pid + 1, "SIGKILL"]);
    state = await run(engine, id);
    expect(state.judge?.endedAt).toBe(new Date(system.nowMs).toISOString());
  });

  it("retries a failed identity check instead of giving up", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.ignoresTerm.add(pid + 1);
    system.startFailures.set(pid + 1, 2);
    await engine.tick();
    await engine.stop(id);
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    expect(system.alive.has(pid + 1)).toBe(false);
    expect((await run(engine, id)).problems).toEqual([]);
  });

  it("reports a shutdown it cannot confirm instead of a clean stop", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.ignoresTerm.add(pid + 1);
    // The reviewer's identity can never be checked, so it is never signalled on its own.
    system.startFailures.set(pid + 1, 1_000);
    await engine.tick();
    await engine.stop(id);
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "stopped");
    const state = await run(engine, id);
    expect(state.problems).toEqual([
      expect.objectContaining({
        code: "incomplete-shutdown",
        severity: "error",
        detail: `Could not check whether these ended: ${pid + 1}.`,
      }),
    ]);
    expect(system.signals.filter(([target]) => target === pid + 1)).toEqual([]);
  });

  it("signals the process group only while the root is still the engine's child", async () => {
    const system = new FakeSystem();
    commandMode(system);
    let statusStarted = false;
    system.on(
      (argv) => argv.join(" ") === "scripts/review-gate status",
      (_argv, options) =>
        new Promise((resolve) => {
          statusStarted = true;
          options.signal?.addEventListener("abort", () => resolve({ exitCode: null, aborted: true }));
        }),
    );
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "bun scripts/review-gate.ts run");
    await engine.tick();
    system.kill(pid);
    system.lastLaunch.exit({ exitCode: 1 });
    await settle(() => statusStarted);
    // The root was reaped; another process now has its pid.
    system.process(pid, 1, "/usr/bin/vim notes.txt", 0);
    await engine.stop(id);
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    expect(system.signals).toEqual([]);
    expect(system.alive.has(pid)).toBe(true);
  });

  it("reports an unconfirmed shutdown when the processes could not be listed", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    // Stop before any observation; the reviewer runs in its own process group.
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    system.psFails = true;
    await engine.stop(id);
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("stopped");
    expect(system.alive.has(pid + 1)).toBe(true);
    expect(state.problems).toEqual([
      expect.objectContaining({
        code: "incomplete-shutdown",
        detail: "Could not list the review's processes, so processes it started in their own group may still run.",
      }),
    ]);
  });

  it("treats a printed result as finishing, so Stop keeps it", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.lastLaunch.print(REVIEW_STDOUT);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    await engine.tick();
    expect(await run(engine, id)).toMatchObject({ phase: "finishing", subStep: "Waiting for entire review --profile quick to finish" });
    await engine.stop(id);
    await settle(() => (engine.getRun(id) as { run: RunState }).run.phase === "done");
    const state = await run(engine, id);
    expect(state.problems.map((problem) => problem.code)).toEqual(["reviewer-unrecorded", "stopped-while-finishing"]);
    expect(state.problems[1]?.detail).toMatch(/^entire review --profile quick was stopped/);
    expect(state.verdict).toBe("approve");
  });

  it("does not stop runs started outside Paseo, and reports unknown runs", async () => {
    const system = new FakeSystem();
    system.process(5000, 1, "entire review --profile quick");
    system.cwds.set(5000, CHECKOUT);
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    const external = listed.ok ? listed.runs[0] : undefined;
    expect(await engine.stop(external?.id as string)).toMatchObject({ ok: false, error: { code: "not_supported" } });
    expect(await engine.stop("run-unknown")).toMatchObject({ ok: false, error: { code: "run_not_found" } });
  });
});

describe("reviews started outside Paseo", () => {
  it("are found by working directory, followed, and finished from the manifest", async () => {
    const system = new FakeSystem();
    system.process(5000, 4000, "entire review --profile quick", 3);
    system.process(5001, 5000, CLAUDE, 2);
    system.process(6000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, `${CHECKOUT}/src`);
    system.cwds.set(6000, "/tmp/example-repo-other");
    const engine = system.engine();

    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs.map((entry) => [entry.origin, entry.pid, entry.phase])).toEqual([["external", 5000, "starting"]]);
    const id = (listed.ok && listed.runs[0]?.id) as string;
    expect(id).toMatch(/^outside-ws-example-5000-/);
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "run_active" } });

    await engine.tick();
    expect(await run(engine, id)).toMatchObject({ phase: "reviewing", command: ["entire", "review", "--profile", "quick"] });

    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.nowMs = Date.UTC(2026, 0, 2, 3, 4, 30);
    system.kill(5001);
    system.kill(5000);
    await engine.tick();
    const state = await run(engine, id);
    expect(state).toMatchObject({ phase: "done", origin: "external", exitCode: null, verdict: "approve" });
    expect(state.reviewers[0]).toMatchObject({ status: "succeeded", inManifest: true });

    // Listing again does not detect the finished run twice.
    const again = await engine.listRuns("ws-example");
    expect(again.ok && again.runs).toHaveLength(1);
  });

  it("are found through Entire's live reviewer sessions when the working directory is unreadable", async () => {
    const system = new FakeSystem();
    system.process(5000, 1, "entire review --profile quick");
    const owner = system.process(4103, 5000, CLAUDE);
    system.files[`${COMMON_DIR}/entire-sessions/00000000-0000-4000-8000-0000000000b1.json`] = sessionStateJson({
      owner: { pid: 4103, start: String(owner.startedAtMs / 1000 + 0.4) },
    });
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs.map((entry) => entry.pid)).toEqual([5000]);
  });

  it("are shown while the gate's marker file exists", async () => {
    const system = new FakeSystem();
    commandMode(system, { markerFile: "review-gate/round.lock" });
    system.markers.add(`${COMMON_DIR}/review-gate/round.lock`);
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    const id = (listed.ok && listed.runs[0]?.id) as string;
    expect(await run(engine, id)).toMatchObject({ origin: "external", phase: "starting", gate: { roundRunning: true } });

    await engine.tick();
    expect((await run(engine, id)).phase).toBe("starting");
    system.markers.clear();
    await engine.tick();
    // No Entire result was found for the round, so it is not reported as done.
    expect(await run(engine, id)).toMatchObject({
      phase: "failed",
      failure: "The gate's round ended, and no Entire review result was found for it.",
    });
  });

  it("end as failed when Entire recorded no result for them", async () => {
    const system = new FakeSystem();
    system.process(5000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, CHECKOUT);
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    const id = (listed.ok && listed.runs[0]?.id) as string;
    // An older manifest does not count for this run.
    system.files[`${MANIFESTS}/20260102T030300-00000000-0000-4000-8000-0000000000a9.json`] = manifestJson({
      created_at: "2026-01-02T03:03:00Z",
    });
    system.kill(5000);
    system.advance(30_000);
    await engine.tick();
    expect(await run(engine, id)).toMatchObject({
      phase: "failed",
      failure: "The review ended outside Paseo, and Entire recorded no result for it.",
    });
  });

  it("ignore reviews in a nested worktree inside this checkout", async () => {
    const system = new FakeSystem();
    const nested = `${CHECKOUT}/.worktrees/other`;
    system.toplevels.set(nested, nested);
    system.process(5000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, `${nested}/src`);
    system.process(5100, 1, "entire review --profile quick", 3);
    system.cwds.set(5100, `${CHECKOUT}/src`);
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs.map((entry) => entry.pid)).toEqual([5100]);
  });

  it("ignore session evidence whose owner pid now belongs to another process", async () => {
    const system = new FakeSystem();
    system.process(5000, 1, "entire review --profile quick", 3);
    system.process(4103, 5000, CLAUDE, 2);
    // The session's owner started long before the process that has its pid now.
    system.files[`${COMMON_DIR}/entire-sessions/00000000-0000-4000-8000-0000000000b1.json`] = sessionStateJson({
      owner: { pid: 4103, start: String(system.nowMs / 1000 - 3_600) },
    });
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs).toEqual([]);
  });

  it("let an observed nested-worktree directory outweigh session evidence", async () => {
    const system = new FakeSystem();
    const nested = `${CHECKOUT}/.worktrees/other`;
    system.toplevels.set(nested, nested);
    system.process(5000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, nested);
    const owner = system.process(4103, 5000, CLAUDE, 2);
    system.files[`${COMMON_DIR}/entire-sessions/00000000-0000-4000-8000-0000000000b1.json`] = sessionStateJson({
      owner: { pid: 4103, start: String(owner.startedAtMs / 1000) },
    });
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs).toEqual([]);
  });

  it("share one in-flight process snapshot between concurrent queries", async () => {
    const system = new FakeSystem();
    system.workspaces.add("ws-other").add("ws-third");
    const engine = system.engine();
    await Promise.all([engine.listRuns("ws-example"), engine.listRuns("ws-other"), engine.listRuns("ws-third")]);
    expect(system.listings.ps).toBe(1);
  });

  it("share one discovery snapshot and cached session state across queries", async () => {
    const system = new FakeSystem();
    for (let index = 0; index < 20; index += 1) {
      system.files[`${COMMON_DIR}/entire-sessions/00000000-0000-4000-8000-${String(index).padStart(12, "0")}.json`] =
        sessionStateJson({ phase: "ended", ended_at: "2026-01-02T04:05:00+01:00" });
    }
    system.workspaces.add("ws-other").add("ws-third");
    const engine = system.engine();
    await engine.listRuns("ws-example");
    await engine.listRuns("ws-other");
    expect(system.listings.ps).toBe(1);
    const reads = system.fileReads;
    system.advance(5_000);
    await engine.listRuns("ws-example");
    expect(system.listings.ps).toBe(2);
    expect(system.fileReads).toBe(reads);
  });

  it("do not include the plugin's own runs", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.cwds.set(pid, CHECKOUT);
    await engine.tick();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs.map((entry) => entry.id)).toEqual([id]);
  });
});

describe("checks and gate status", () => {
  it("caches checks for a minute unless refreshed", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const first = await engine.runChecks("ws-example");
    expect(first).toMatchObject({ ok: true, entireVersion: "0.13.2" });
    const count = system.commands.length;
    await engine.runChecks("ws-example");
    expect(system.commands.length).toBe(count);
    await engine.runChecks("ws-example", true);
    expect(system.commands.length).toBeGreaterThan(count);
    system.advance(61_000);
    const commands = system.commands.length;
    await engine.runChecks("ws-example");
    expect(system.commands.length).toBeGreaterThan(commands);
  });

  it("runs the status command with caching and reports the marker", async () => {
    const system = new FakeSystem();
    commandMode(system, { markerFile: "review-gate/round.lock" });
    let calls = 0;
    system.on(
      (argv) => argv.join(" ") === "scripts/review-gate status",
      (_argv, options) => {
        calls += 1;
        expect(options.timeoutMs).toBe(30_000);
        expect(options.env.CLAUDECODE).toBeUndefined();
        return { exitCode: 0, stdout: '{"outcome":"pass"}' };
      },
    );
    const engine = system.engine();
    expect(await engine.gateStatus("ws-example", false)).toMatchObject({
      ok: true,
      gate: { state: "ok", json: { outcome: "pass" }, roundRunning: false },
    });
    await engine.gateStatus("ws-example", false);
    expect(calls).toBe(1);
    await engine.gateStatus("ws-example", true);
    expect(calls).toBe(2);
  });

  it("has no gate status without a status command", async () => {
    const system = new FakeSystem();
    expect(await system.engine().gateStatus("ws-example", false)).toEqual({ ok: true, gate: null });
  });
});

describe("findings from the review of the run engine", () => {
  it("keeps Entire's result when Stop arrives after the result was parsed but before the phase changed", async () => {
    const system = new FakeSystem();
    commandMode(system, { markerFile: "review-gate/round.lock" });
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.lastLaunch.print(REVIEW_STDOUT);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    let releaseMarker!: () => void;
    system.markerGate = new Promise((resolve) => {
      releaseMarker = resolve;
    });
    // The tick parses "Review complete." and then waits on the marker check.
    const tick = engine.tick();
    await settle();
    await engine.stop(id);
    releaseMarker();
    await tick;
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("done");
    expect(state.problems.map((problem) => problem.code)).toContain("stopped-while-finishing");
  });

  it("finishes a stopped run whose root survives SIGKILL, and reports the survivor", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.unkillable.add(pid);
    await engine.tick();
    await engine.stop(id);
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("stopped");
    expect(state.problems).toEqual([
      expect.objectContaining({ code: "incomplete-shutdown", detail: `Still running after SIGKILL: ${pid}.` }),
    ]);
    // The surviving review still occupies the checkout.
    system.cwds.set(pid, CHECKOUT);
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "run_active" } });
  });

  it("does not hand a run's cancelled status command to another caller", async () => {
    const system = new FakeSystem();
    commandMode(system);
    let runStatusStarted = false;
    system.on(
      (argv) => argv.join(" ") === "scripts/review-gate status",
      (_argv, options) => {
        if (!options.signal) return { exitCode: 0, stdout: '{"outcome":"pass"}' };
        runStatusStarted = true;
        return new Promise((resolve) => {
          options.signal?.addEventListener("abort", () => resolve({ exitCode: null, aborted: true }));
        });
      },
    );
    const engine = system.engine();
    const id = await started(system, engine);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => runStatusStarted);
    const query = engine.gateStatus("ws-example", false);
    await engine.stop(id);
    expect(await query).toMatchObject({ ok: true, gate: { state: "ok", json: { outcome: "pass" } } });
  });

  it("takes a fresh process snapshot for Start's check", async () => {
    const system = new FakeSystem();
    const engine = system.engine({ detectionIntervalMs: 60_000 });
    await engine.listRuns("ws-example");
    // A review starts outside Paseo right after the shared snapshot was taken.
    system.process(5000, 1, "entire review --profile quick", 0);
    system.cwds.set(5000, CHECKOUT);
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "run_active" } });
  });

  it("shows an outside review in every workspace on the same checkout", async () => {
    const system = new FakeSystem();
    system.workspaces.add("ws-other");
    system.process(5000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, CHECKOUT);
    const engine = system.engine();
    const first = await engine.listRuns("ws-example");
    const second = await engine.listRuns("ws-other");
    expect(first.ok && first.runs.map((entry) => entry.pid)).toEqual([5000]);
    expect(second.ok && second.runs.map((entry) => entry.pid)).toEqual([5000]);
    expect((await engine.listRuns("ws-other")).ok && (await engine.listRuns("ws-other") as { runs: RunState[] }).runs).toHaveLength(1);
  });

  it("does not start a second review on a checkout another workspace is reviewing", async () => {
    const system = new FakeSystem();
    system.workspaces.add("ws-other");
    const engine = system.engine();
    await started(system, engine);
    expect(await engine.start({ workspaceId: "ws-other" })).toMatchObject({ ok: false, error: { code: "run_active" } });
  });

  it("gives marker-only runs their own ids per workspace", async () => {
    const system = new FakeSystem();
    system.workspaces.add("ws-other");
    commandMode(system, { markerFile: "review-gate/round.lock" });
    system.markers.add(`${COMMON_DIR}/review-gate/round.lock`);
    const engine = system.engine();
    const [first, second] = await Promise.all([engine.listRuns("ws-example"), engine.listRuns("ws-other")]);
    const firstIds = first.ok ? first.runs.map((entry) => entry.id) : [];
    const secondIds = second.ok ? second.runs.map((entry) => entry.id) : [];
    expect(firstIds).toHaveLength(1);
    expect(secondIds).toHaveLength(1);
    expect(firstIds[0]).not.toBe(secondIds[0]);
    expect((engine.getRun(firstIds[0] as string) as { run: RunState }).run.workspaceId).toBe("ws-example");
  });

  it("accepts a review in a checkout directory whose name starts with two dots", async () => {
    const system = new FakeSystem();
    system.process(5000, 1, "entire review --profile quick", 3);
    system.cwds.set(5000, `${CHECKOUT}/..drafts`);
    const engine = system.engine();
    const listed = await engine.listRuns("ws-example");
    expect(listed.ok && listed.runs.map((entry) => entry.pid)).toEqual([5000]);
  });

  it("ignores activity results that arrive after the run ended", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 4);
    let releasePoll!: () => void;
    system.pollGate = new Promise((resolve) => {
      releasePoll = resolve;
    });
    const tick = engine.tick();
    await settle();
    system.kill(pid + 1);
    system.kill(pid);
    system.lastLaunch.print(REVIEW_STDOUT);
    system.advance(30_000);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    system.activity.set("claude-code:model-a", {
      linkedBy: "heuristic",
      activity: { summary: "late", updatedAt: new Date(system.nowMs).toISOString() },
    });
    releasePoll();
    await tick;
    expect((await run(engine, id)).reviewers[0]?.activity).toBeUndefined();
  });

  it("keeps the checkout taken while a custom command that survived Stop still runs", async () => {
    const system = new FakeSystem();
    commandMode(system);
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    // A gate without an Entire child or marker, which outside detection cannot recognize.
    system.process(pid, 1, "bun scripts/review-gate.ts run");
    system.unkillable.add(pid);
    await engine.tick();
    await engine.stop(id);
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    expect((await run(engine, id)).phase).toBe("stopped");
    expect(await engine.start({ workspaceId: "ws-example" })).toMatchObject({ ok: false, error: { code: "run_active" } });

    // Once that process is really gone, the checkout is free again.
    const survivor = system.lastLaunch;
    system.unkillable.delete(pid);
    system.kill(pid);
    survivor.exit({ exitCode: null, signal: "SIGKILL" });
    const next = await engine.start({ workspaceId: "ws-example" });
    expect(next.ok).toBe(true);
  });

  it("gives a reused pid's process tree to its own reviewer, not the finished one", async () => {
    const system = new FakeSystem();
    const engine = system.engine();
    const id = await started(system, engine);
    const pid = system.lastLaunch.pid as number;
    system.process(pid, 1, "entire review --profile quick");
    system.process(pid + 1, pid, CLAUDE, 10);
    system.process(pid + 10, pid + 1, "entire hooks claude-code stop", 9);
    await engine.tick();
    // That reviewer ends; a new one starts later with the same pid and another child.
    system.kill(pid + 10);
    system.kill(pid + 1);
    await engine.tick();
    system.advance(5_000);
    system.process(pid + 1, pid, CLAUDE, 0);
    system.process(pid + 20, pid + 1, "entire hooks claude-code user-prompt-submit", 0);
    await engine.tick();
    const reviewers = system.trackers[0]?.reviewers;
    const list = typeof reviewers === "function" ? reviewers() : (reviewers ?? []);
    expect(list.map((reviewer) => [reviewer.key, reviewer.descendantPids])).toEqual([
      ["claude-code:model-a", [pid + 1, pid + 10]],
      ["claude-code:model-a#2", [pid + 1, pid + 20]],
    ]);
    expect((await run(engine, id)).reviewers.map((reviewer) => reviewer.status)).toEqual(["finished", "running"]);
  });

  it("ends a run promptly when Stop arrives during the checkout comparison", async () => {
    const system = new FakeSystem();
    let afterSignal: AbortSignal | undefined;
    let comparing = false;
    let calls = 0;
    const engine = system.engine({
      snapshotCheckout: (_cwd, signal) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ head: "0123456789abcdef", entries: new Map(), incomplete: false });
        afterSignal = signal;
        comparing = true;
        // The comparison only ends when Stop aborts it.
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () =>
            resolve({ head: "0123456789abcdef", entries: null, incomplete: true, interrupted: true }),
          );
        });
      },
    });
    const id = await started(system, engine);
    system.lastLaunch.print(REVIEW_STDOUT);
    system.files[`${MANIFESTS}/${MANIFEST_NAME}`] = manifestJson();
    system.advance(30_000);
    system.lastLaunch.exit({ exitCode: 0 });
    await settle(() => comparing);
    expect(await run(engine, id)).toMatchObject({ phase: "finishing", subStep: "Comparing the checkout" });
    expect(afterSignal).toBeDefined();

    expect(await engine.stop(id)).toMatchObject({ ok: true, run: { phase: "stopping", subStep: "Ending the checkout comparison" } });
    await settle(() => isTerminal((engine.getRun(id) as { run: RunState }).run.phase));
    const state = await run(engine, id);
    expect(state.phase).toBe("done");
    expect(state.verdict).toBe("approve");
    const problems = Object.fromEntries(state.problems.map((problem) => [problem.code, problem]));
    expect(problems["stopped-while-finishing"]?.detail).toMatch(/^The checkout comparison was stopped before finishing/);
    expect(problems["checkout-unverified"]).toMatchObject({ title: "The checkout could not be compared" });
  });
});
