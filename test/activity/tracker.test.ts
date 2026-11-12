import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createActivityTracker } from "../../server/activity";
import type { ActivityTrackerOptions, ReviewerProcessInfo } from "../../server/activity";
import { reviewerActivitySchema } from "../../shared/run-state";
import {
  COMMIT,
  RUN_START,
  appendJsonl,
  at,
  claudeAssistant,
  claudeStart,
  claudeToolResult,
  claudeTranscriptPath,
  codexEvent,
  codexItem,
  codexStart,
  codexTokens,
  createSandbox,
  entireLogLine,
  entireLogPath,
  rolloutPath,
  setMtime,
  writeEntireState,
  writeJsonl,
  type Sandbox,
} from "./fixtures";

let sandbox: Sandbox;
let clock: number;

beforeEach(() => {
  sandbox = createSandbox();
  clock = RUN_START + 5_000;
});
afterEach(() => sandbox.cleanup());

function tracker(reviewers: ReviewerProcessInfo[] | (() => ReviewerProcessInfo[]), extra: Partial<ActivityTrackerOptions> = {}) {
  return createActivityTracker({
    checkout: sandbox.checkout,
    gitCommonDir: sandbox.commonDir,
    runStartedAt: new Date(RUN_START),
    reviewers,
    headCommit: COMMIT,
    homeDir: sandbox.home,
    now: () => clock,
    entireSessionList: false,
    ...extra,
  });
}

function expectValidActivity(activity: unknown) {
  expect(reviewerActivitySchema.safeParse(activity).success).toBe(true);
}

const claudeReviewer: ReviewerProcessInfo = { key: "claude-code:claude-model-a", agent: "claude-code", pid: 5001, startedAt: at(100), model: "claude-model-a" };
const codexReviewer: ReviewerProcessInfo = { key: "codex:codex-model-a", agent: "codex", pid: 5002, descendantPids: [5003], startedAt: at(100), model: "codex-model-a" };

describe("createActivityTracker: Entire session links", () => {
  it("links a Claude reviewer by owner pid and follows its transcript and Entire's log", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-session-1");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-session-1", cwd: sandbox.checkout, offsetMs: 300 }));
    writeEntireState(sandbox.commonDir, {
      sessionId: "claude-session-1",
      agentType: "Claude Code",
      worktreePath: sandbox.checkout,
      transcriptPath: transcript,
      ownerPid: 5001,
      offsetMs: 400,
    });
    // The launching agent's own Entire session in the same checkout.
    writeEntireState(sandbox.commonDir, { sessionId: "parent-session", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 4000, offsetMs: 1_000, kind: "" });

    const activity = tracker([claudeReviewer]);
    let result = (await activity.poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "claude-session-1", transcriptPath: transcript, ended: false });
    expect(result?.activity?.summary).toBe("Starting");

    appendJsonl(transcript, [
      claudeAssistant({
        id: "msg-1",
        offsetMs: 2_000,
        blocks: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: path.join(sandbox.checkout, "src/index.ts") } }],
        stop: "tool_use",
        usage: { input: 100, output: 10 },
      }),
      claudeToolResult("tool-1", 2_500),
    ]);
    result = (await activity.poll()).get(claudeReviewer.key);
    expect(result?.activity).toMatchObject({ summary: "Read src/index.ts", turns: 1, toolCalls: 1, inputTokens: 100, outputTokens: 10, updatedAt: at(2_000) });
    expect(result?.model).toBe("claude-model-a");
    expectValidActivity(result?.activity);

    writeJsonl(entireLogPath(sandbox.checkout), [
      entireLogLine({ offsetMs: 400, sessionId: "claude-session-1", msg: "session-start", sessionRef: transcript }),
      entireLogLine({ offsetMs: 6_000, sessionId: "claude-session-1", msg: "session-end" }),
    ]);
    result = (await activity.poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ ended: true, endedAt: at(6_000) });
    expect(result?.activity).toMatchObject({ summary: "Done", turns: 1, updatedAt: at(6_000) });
    expect(JSON.stringify(result)).not.toMatch(/MUST NOT SHOW/);
  });

  it("links a Codex reviewer through the native child process Entire records", async () => {
    const transcript = rolloutPath(sandbox.codexHome, RUN_START + 1_000, "codex-thread-1");
    writeJsonl(transcript, [
      ...codexStart({ threadId: "codex-thread-1", cwd: sandbox.checkout, offsetMs: 1_000 }),
      codexItem(1_500, { type: "reasoning", summary: [] }),
    ]);
    writeEntireState(sandbox.commonDir, {
      sessionId: "codex-thread-1",
      agentType: "Codex",
      worktreePath: sandbox.checkout,
      transcriptPath: transcript,
      ownerPid: 5003,
      // Too late to match by start time: only the pid links it.
      offsetMs: 30_000,
      phase: "ended",
      endedOffsetMs: 39_000,
      model: "codex-model-a",
    });
    const result = (await tracker([codexReviewer]).poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-1", model: "codex-model-a", ended: true, endedAt: at(39_000) });
    expect(result?.activity?.summary).toBe("Done");
  });

  it("links by agent and start time when the reviewer's pid is unknown", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-session-2");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-session-2", cwd: sandbox.checkout, offsetMs: 300 }));
    writeEntireState(sandbox.commonDir, { sessionId: "claude-session-2", agentType: "Claude Code", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 7777, offsetMs: 400 });
    // A Codex review session at the same time is not a Claude reviewer's.
    writeEntireState(sandbox.commonDir, { sessionId: "codex-other", agentType: "Codex", worktreePath: sandbox.checkout, ownerPid: 7778, offsetMs: 300 });
    const reviewer = { ...claudeReviewer, pid: undefined };
    const result = (await tracker([reviewer]).poll()).get(reviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "claude-session-2" });
  });

  it("prefers the owner pid over a session that started closer to the reviewer", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "closer", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 9999, offsetMs: 150 });
    writeEntireState(sandbox.commonDir, { sessionId: "owned", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 3_000 });
    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "owned" });
  });

  it("ignores Entire sessions of other worktrees, even with a matching pid", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "elsewhere", agentType: "Claude Code", worktreePath: "/tmp/example-repo-other-worktree", ownerPid: 5001, offsetMs: 400 });
    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toEqual({ linkedBy: "none" });
  });

  it("uses Entire's session list when the state directory is missing", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "listed-session");
    writeJsonl(transcript, claudeStart({ sessionId: "listed-session", cwd: sandbox.checkout, offsetMs: 300 }));
    const list = async () => [
      { session_id: "listed-session", agent: "Claude Code", status: "active", kind: "agent_review", worktree_path: sandbox.checkout, started_at: at(450) },
    ];
    const reviewer = { ...claudeReviewer, pid: undefined };
    const result = (await tracker([reviewer], { entireSessionList: list }).poll()).get(reviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "listed-session", transcriptPath: transcript });
    expect(result?.activity?.summary).toBe("Starting");
  });
});

describe("createActivityTracker: session file heuristics", () => {
  function writeRollout(threadId: string, offsetMs: number, options: Partial<Parameters<typeof codexStart>[0]> = {}) {
    const filePath = rolloutPath(sandbox.codexHome, RUN_START + offsetMs, threadId);
    writeJsonl(filePath, codexStart({ threadId, cwd: sandbox.checkout, offsetMs, ...options }));
    return filePath;
  }

  it("links a Codex reviewer without Entire hooks by directory, commit, origin and start time", async () => {
    const match = writeRollout("codex-match", 1_100);
    writeRollout("codex-interactive", 1_000, { originator: "codex_cli_rs", source: "cli" });
    writeRollout("codex-other-dir", 1_000, { cwd: "/tmp/example-other-repo" });
    writeRollout("codex-other-commit", 1_000, { commit: "2222222222222222222222222222222222222222" });
    writeRollout("codex-earlier-run", -600_000);

    const activity = tracker([codexReviewer]);
    let result = (await activity.poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-match", transcriptPath: match, model: "codex-model-a", ended: false });
    expect(result?.activity?.summary).toBe("Starting");

    appendJsonl(match, [
      codexItem(2_000, { type: "custom_tool_call", name: "exec", input: "SECRET" }),
      codexTokens(2_000, 500, 20),
      codexEvent(2_400, { type: "item_completed", item: { type: "CommandExecution", command: ["/bin/zsh", "-lc", "npm test"], parsed_cmd: [{ type: "unknown", cmd: "npm test" }] } }),
    ]);
    result = (await activity.poll()).get(codexReviewer.key);
    expect(result?.activity).toMatchObject({ summary: "Shell: npm test", toolCalls: 1, turns: 1, inputTokens: 500, outputTokens: 20 });
    expectValidActivity(result?.activity);

    appendJsonl(match, [codexEvent(4_000, { type: "task_complete", duration_ms: 2_900 })]);
    result = (await activity.poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ ended: true, endedAt: at(4_000) });
    expect(result?.activity?.summary).toBe("Done");
  });

  it("upgrades a heuristic link once Entire records the session, keeping what was read", async () => {
    const match = writeRollout("codex-thread-2", 1_100);
    appendJsonl(match, [codexItem(1_500, { type: "function_call", name: "shell", arguments: '{"command":["bash","-lc","git status"]}' })]);
    const activity = tracker([{ ...codexReviewer, descendantPids: undefined }]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });

    writeEntireState(sandbox.commonDir, { sessionId: "codex-thread-2", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: match, ownerPid: 5003, offsetMs: 2_300 });
    appendJsonl(match, [codexItem(3_000, { type: "reasoning", summary: [] })]);
    const result = (await activity.poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-2" });
    expect(result?.activity).toMatchObject({ summary: "Thinking", toolCalls: 1 });
  });

  it("upgrades a heuristic link when Entire records the same session id", async () => {
    const match = writeRollout("codex-thread-3", 1_100);
    const activity = tracker([{ ...codexReviewer, pid: undefined, descendantPids: undefined }]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });

    // No pid, no transcript path and a late start: only the session id ties it to the reviewer.
    writeEntireState(sandbox.commonDir, { sessionId: "codex-thread-3", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 30_000, phase: "ended", endedOffsetMs: 31_000 });
    const result = (await activity.poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-3", transcriptPath: match, ended: true });
  });

  it("tells two Codex reviewers apart by model", async () => {
    const second: ReviewerProcessInfo = { key: "codex:codex-model-b", agent: "codex", pid: 6002, startedAt: at(100), model: "codex-model-b" };
    const fileB = writeRollout("codex-b", 1_050, { model: "codex-model-b" });
    const fileA = writeRollout("codex-a", 1_150, { model: "codex-model-a" });
    const results = await tracker([second, codexReviewer]).poll();
    expect(results.get(second.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: fileB });
    expect(results.get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: fileA });
  });

  it("links a Claude reviewer from its project folder and ignores the judge and other sessions", async () => {
    const reviewerFile = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-heuristic");
    writeJsonl(reviewerFile, [
      ...claudeStart({ sessionId: "claude-heuristic", cwd: sandbox.checkout, offsetMs: 400 }),
      claudeAssistant({ id: "msg-1", offsetMs: 1_500, blocks: [{ type: "thinking", thinking: "x" }] }),
    ]);
    const interactive = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-interactive");
    writeJsonl(interactive, [
      ...claudeStart({ sessionId: "claude-interactive", cwd: sandbox.checkout, offsetMs: 300, entrypoint: "cli" }),
      claudeAssistant({ id: "msg-2", offsetMs: 900, blocks: [{ type: "text", text: "x" }] }),
    ]);
    const old = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-old");
    writeJsonl(old, [...claudeStart({ sessionId: "claude-old", cwd: sandbox.checkout, offsetMs: 200 }), claudeAssistant({ id: "m", offsetMs: 300, blocks: [] })]);
    setMtime(old, RUN_START - 3_600_000);
    const judgeCwd = "/tmp/example-tmp/entire-textgen-12345";
    const judge = claudeTranscriptPath(sandbox.claudeHome, judgeCwd, "judge-session");
    writeJsonl(judge, [...claudeStart({ sessionId: "judge-session", cwd: judgeCwd, offsetMs: 300 }), claudeAssistant({ id: "j", offsetMs: 400, blocks: [] })]);

    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ linkedBy: "heuristic", sessionId: "claude-heuristic", transcriptPath: reviewerFile });
    expect(result?.activity).toMatchObject({ summary: "Thinking", turns: 1 });
  });

  it("does not link a reviewer to the judge's session", async () => {
    const judgeCwd = "/tmp/example-tmp/entire-textgen-12345";
    writeJsonl(claudeTranscriptPath(sandbox.claudeHome, judgeCwd, "judge-session"), [
      ...claudeStart({ sessionId: "judge-session", cwd: judgeCwd, offsetMs: 300 }),
      claudeAssistant({ id: "j", offsetMs: 400, blocks: [{ type: "text", text: "x" }], stop: "end_turn" }),
    ]);
    // Even a judge transcript that sits in the checkout's project folder is skipped.
    writeJsonl(claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "judge-copy"), [
      ...claudeStart({ sessionId: "judge-copy", cwd: judgeCwd, offsetMs: 300 }),
      claudeAssistant({ id: "j", offsetMs: 400, blocks: [] }),
    ]);
    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toEqual({ linkedBy: "none" });
  });

  it("waits for a Codex rollout's model before linking", async () => {
    const filePath = rolloutPath(sandbox.codexHome, RUN_START + 1_100, "codex-early");
    writeJsonl(filePath, codexStart({ threadId: "codex-early", cwd: sandbox.checkout, offsetMs: 1_100 }).slice(0, 2));
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    appendJsonl(filePath, codexStart({ threadId: "codex-early", cwd: sandbox.checkout, offsetMs: 1_100 }).slice(2));
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });
  });
});

describe("createActivityTracker: robustness", () => {
  it("reports unlinked reviewers when nothing exists yet", async () => {
    const results = await tracker([claudeReviewer, codexReviewer, { key: "other", agent: "gemini", startedAt: at(100) }]).poll();
    expect([...results.values()]).toEqual([{ linkedBy: "none" }, { linkedBy: "none" }, { linkedBy: "none" }]);
  });

  it("keeps the link but reports no activity for a transcript in an unknown format", async () => {
    const transcript = path.join(sandbox.root, "custom-agent", "session.jsonl");
    writeJsonl(transcript, [{ kind: "something", data: 1 }, { kind: "else" }]);
    writeEntireState(sandbox.commonDir, { sessionId: "custom-session", agentType: "Custom Agent", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 8001, offsetMs: 400 });
    const reviewer: ReviewerProcessInfo = { key: "custom", agent: "custom-agent", pid: 8001, startedAt: at(100) };
    const result = (await tracker([reviewer]).poll()).get("custom");
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "custom-session", ended: false });
    expect(result?.activity).toBeUndefined();
  });

  it("skips Entire state files in an unknown format", async () => {
    mkdirSync(path.join(sandbox.commonDir, "entire-sessions"), { recursive: true });
    writeFileSync(path.join(sandbox.commonDir, "entire-sessions", "weird.json"), JSON.stringify(["not", "an", "object"]));
    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toEqual({ linkedBy: "none" });
  });

  it("follows reviewers that appear between polls", async () => {
    const reviewers: ReviewerProcessInfo[] = [];
    const activity = tracker(() => reviewers);
    expect((await activity.poll()).size).toBe(0);
    reviewers.push(claudeReviewer);
    expect((await activity.poll()).get(claudeReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("shares one poll between concurrent callers and stops after close", async () => {
    const activity = tracker([claudeReviewer]);
    const [first, second] = [activity.poll(), activity.poll()];
    expect(first).toBe(second);
    await first;
    activity.close();
    expect((await activity.poll()).size).toBe(0);
  });

  it("never rejects, even when the reviewer list throws", async () => {
    const activity = tracker(() => {
      throw new Error("engine failure");
    });
    await expect(activity.poll()).resolves.toEqual(new Map());
  });
});
