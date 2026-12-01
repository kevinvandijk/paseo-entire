import { mkdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createActivityTracker } from "../../server/activity";
import type { ActivityTracker, ActivityTrackerOptions, ReviewerProcessInfo } from "../../server/activity";
import { nodeActivityFs } from "../../server/activity/fs";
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
    // The fixtures write Entire's owner start as macOS does: epoch seconds.
    platform: "darwin",
    ...extra,
  });
}

function expectValidActivity(activity: unknown) {
  expect(reviewerActivitySchema.safeParse(activity).success).toBe(true);
}

const claudeReviewer: ReviewerProcessInfo = { key: "claude-code:claude-model-1", agent: "claude-code", pid: 5001, startedAt: at(100), model: "claude-model-1" };
const codexReviewer: ReviewerProcessInfo = { key: "codex:codex-model-1", agent: "codex", pid: 5002, descendantPids: [5003], startedAt: at(100), model: "codex-model-1" };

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
    expect(result?.model).toBe("claude-model-1");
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
    // Outside Codex's session folders, so only the owner link (not file discovery) can find it.
    const transcript = path.join(sandbox.root, "elsewhere", "rollout-codex-thread-1.jsonl");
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
      // The native child started just after the launcher; the session registered much later,
      // too late to match by start time: only the pid links it.
      ownerStartOffsetMs: 600,
      offsetMs: 30_000,
      phase: "ended",
      endedOffsetMs: 39_000,
      model: "codex-model-1",
    });
    const result = (await tracker([codexReviewer]).poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-1", model: "codex-model-1", ended: true, endedAt: at(39_000) });
    expect(result?.activity?.summary).toBe("Done");
  });

  it("on Linux, where Entire's owner start is not a time, links by owner pid and the session's start", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-session-linux");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-session-linux", cwd: sandbox.checkout, offsetMs: 300 }));
    // Read as epoch seconds this would be an hour before the reviewer, too early to be its process.
    writeEntireState(sandbox.commonDir, { sessionId: "claude-session-linux", agentType: "Claude Code", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 5001, ownerStartOffsetMs: -3_600_000, offsetMs: 400 });
    const result = (await tracker([claudeReviewer], { platform: "linux" }).poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "claude-session-linux" });
    // On macOS the same value is a time, and rules the owner link out.
    expect((await tracker([claudeReviewer], { platform: "darwin" }).poll()).get(claudeReviewer.key)?.linkedBy).not.toBe("entire-session");
  });

  it("does not give a second reviewer a session file Entire's log names for another session", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-owned");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-owned", cwd: sandbox.checkout, offsetMs: 300 }));
    writeEntireState(sandbox.commonDir, { sessionId: "claude-owned", agentType: "Claude Code", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 5001, offsetMs: 400 });
    // Another review session without a transcript path in its state; the log names the same file.
    writeEntireState(sandbox.commonDir, { sessionId: "claude-other", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 7777, offsetMs: 500 });
    writeJsonl(entireLogPath(sandbox.checkout), [entireLogLine({ offsetMs: 500, sessionId: "claude-other", msg: "session-start", sessionRef: transcript })]);
    const second: ReviewerProcessInfo = { key: "claude-code:second", agent: "claude-code", startedAt: at(150), model: "claude-model-1" };
    const results = await tracker([claudeReviewer, second]).poll();
    expect(results.get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: transcript });
    expect(results.get(second.key)).toEqual({ linkedBy: "none" });
  });

  describe("one session file per reviewer", () => {
    const second: ReviewerProcessInfo = { key: "claude-code:second", agent: "claude-code", startedAt: at(150), model: "claude-model-1" };

    // Named for the owned session, but its records carry another session id, so file discovery
    // offers it to the second reviewer. Entire's state names no transcript.
    function writeSharedFile(): string {
      const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-owned");
      writeJsonl(transcript, [
        ...claudeStart({ sessionId: "claude-copied", cwd: sandbox.checkout, offsetMs: 300 }),
        claudeAssistant({ id: "msg-1", offsetMs: 1_000, blocks: [{ type: "thinking", thinking: "x" }] }),
      ]);
      writeEntireState(sandbox.commonDir, { sessionId: "claude-owned", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 400 });
      return transcript;
    }

    it("does not give a second reviewer the file the first one finds by its session id", async () => {
      const transcript = writeSharedFile();
      const results = await tracker([claudeReviewer, second]).poll();
      expect(results.get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "claude-owned", transcriptPath: transcript });
      expect(results.get(second.key)).toEqual({ linkedBy: "none" });
    });

    it("does not give a second reviewer the file the first one found in an earlier poll", async () => {
      const transcript = writeSharedFile();
      const reviewers = [claudeReviewer];
      const activity = tracker(() => reviewers);
      expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ transcriptPath: transcript });
      reviewers.push(second);
      for (let n = 0; n < 2; n += 1) {
        const results = await activity.poll();
        expect(results.get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: transcript });
        expect(results.get(second.key)).toEqual({ linkedBy: "none" });
      }
    });

    it("gives a file a weaker link follows to the stronger one", async () => {
      const transcript = writeSharedFile();
      const reviewers = [second];
      const activity = tracker(() => reviewers);
      // Alone, it gets the session by start time (and the file by session id).
      expect((await activity.poll()).get(second.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: transcript });
      reviewers.unshift(claudeReviewer);
      const results = await activity.poll();
      expect(results.get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: transcript });
      expect(results.get(second.key)).toEqual({ linkedBy: "none" });
    });
  });

  it("keeps the time it first saw a session ended when Entire records none", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-ended");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-ended", cwd: sandbox.checkout, offsetMs: 300 }));
    writeEntireState(sandbox.commonDir, { sessionId: "claude-ended", agentType: "Claude Code", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 5001, offsetMs: 400, phase: "ended" });
    const activity = tracker([claudeReviewer]);
    const first = (await activity.poll()).get(claudeReviewer.key);
    expect(first).toMatchObject({ ended: true, endedAt: at(5_000) });
    clock += 10_000;
    const second = (await activity.poll()).get(claudeReviewer.key);
    expect(second).toMatchObject({ ended: true, endedAt: at(5_000) });
    expect(second?.activity?.updatedAt).toBe(first?.activity?.updatedAt);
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

  it.each([
    ["opusplan", "claude-sonnet-4-5-20250929"],
    ["claude-3-5-sonnet-latest", "claude-3-5-sonnet-20241022"],
  ])("links a reviewer started with the model alias %s by start time", async (alias, sessionModel) => {
    writeEntireState(sandbox.commonDir, { sessionId: "claude-alias", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 7777, offsetMs: 400, model: sessionModel });
    const reviewer = { ...claudeReviewer, pid: undefined, model: alias };
    const result = (await tracker([reviewer]).poll()).get(reviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "claude-alias", model: sessionModel });
  });

  it("prefers the owner pid over a session that started closer to the reviewer", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "closer", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 9999, offsetMs: 150 });
    writeEntireState(sandbox.commonDir, { sessionId: "owned", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 3_000 });
    const result = (await tracker([claudeReviewer]).poll()).get(claudeReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "owned" });
  });

  it("does not link by start time to a session another known process owns", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "not-mine", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 9999, offsetMs: 300 });
    const activity = tracker([claudeReviewer]);
    expect((await activity.poll()).get(claudeReviewer.key)).toEqual({ linkedBy: "none" });

    writeEntireState(sandbox.commonDir, { sessionId: "mine", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 400 });
    expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "mine" });
  });

  it("replaces a start-time link when the session owned by the reviewer's process appears", async () => {
    // No owner recorded: only agent and start time tie it to the reviewer.
    writeEntireState(sandbox.commonDir, { sessionId: "by-time", agentType: "Claude Code", worktreePath: sandbox.checkout, offsetMs: 300 });
    const activity = tracker([claudeReviewer]);
    expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ sessionId: "by-time" });

    writeEntireState(sandbox.commonDir, { sessionId: "by-owner", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 2_000, ownerStartOffsetMs: 100 });
    expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "by-owner" });
  });

  it("hands a session to the reviewer whose process owns it", async () => {
    const reviewers: ReviewerProcessInfo[] = [{ key: "first", agent: "claude-code", startedAt: at(100) }];
    writeEntireState(sandbox.commonDir, { sessionId: "shared", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 6001, offsetMs: 300 });
    const activity = tracker(() => reviewers);
    expect((await activity.poll()).get("first")).toMatchObject({ sessionId: "shared" });

    reviewers.push({ key: "second", agent: "claude-code", pid: 6001, startedAt: at(250) });
    const results = await activity.poll();
    expect(results.get("second")).toMatchObject({ linkedBy: "entire-session", sessionId: "shared" });
    expect(results.get("first")).toEqual({ linkedBy: "none" });
  });

  it("drops a start-time link when the session turns out to have another owner", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "ownerless", agentType: "Claude Code", worktreePath: sandbox.checkout, offsetMs: 300 });
    const activity = tracker([claudeReviewer]);
    expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "ownerless" });

    writeEntireState(sandbox.commonDir, { sessionId: "ownerless", agentType: "Claude Code", worktreePath: sandbox.checkout, offsetMs: 300, ownerPid: 9999 });
    expect((await activity.poll()).get(claudeReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("drops an owner link when Entire records a different owner for the session", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "owned", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 300 });
    const activity = tracker([claudeReviewer]);
    expect((await activity.poll()).get(claudeReviewer.key)).toMatchObject({ sessionId: "owned" });

    writeEntireState(sandbox.commonDir, { sessionId: "owned", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 9999, offsetMs: 300 });
    expect((await activity.poll()).get(claudeReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("does not link a reused pid to an older session", async () => {
    // Same pid, but an earlier process: before the run, or long before this reviewer started.
    const old = writeEntireState(sandbox.commonDir, { sessionId: "before-run", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: -3_600_000, phase: "ended", endedOffsetMs: -3_500_000 });
    setMtime(old, RUN_START + 1_000);
    const late: ReviewerProcessInfo = { ...claudeReviewer, startedAt: at(60_000) };
    writeEntireState(sandbox.commonDir, { sessionId: "earlier-in-run", agentType: "Claude Code", worktreePath: sandbox.checkout, ownerPid: 5001, offsetMs: 400, phase: "ended", endedOffsetMs: 9_000 });
    clock = RUN_START + 61_000;
    expect((await tracker([late]).poll()).get(late.key)).toEqual({ linkedBy: "none" });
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
    expect(result).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-match", transcriptPath: match, model: "codex-model-1", ended: false });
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
    // Counts the rollout's bytes read per poll.
    let rolloutBytes = 0;
    const fs = {
      ...nodeActivityFs,
      read: async (filePath: string, position: number, length: number) => {
        const chunk = await nodeActivityFs.read(filePath, position, length);
        if (filePath === match) rolloutBytes += chunk.length;
        return chunk;
      },
    };
    const activity = tracker([codexReviewer], { fs });
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });
    const prefixBytes = statSync(match).size;

    writeEntireState(sandbox.commonDir, { sessionId: "codex-thread-2", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: match, ownerPid: 5003, ownerStartOffsetMs: 600, offsetMs: 2_300 });
    appendJsonl(match, [codexItem(3_000, { type: "reasoning", summary: [] })]);
    const appendedBytes = statSync(match).size - prefixBytes;
    rolloutBytes = 0;
    const result = (await activity.poll()).get(codexReviewer.key);
    expect(result).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-2" });
    expect(result?.activity).toMatchObject({ summary: "Thinking", toolCalls: 1 });
    // The upgrade kept the parser and tail: the append, plus at most the 64-byte replacement check.
    expect(rolloutBytes).toBeLessThanOrEqual(appendedBytes + 64);
    expect(rolloutBytes).toBeLessThan(prefixBytes);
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

  it("leaves two indistinguishable Codex sessions unlinked until Entire tells them apart", async () => {
    const second: ReviewerProcessInfo = { key: "codex:second", agent: "codex", pid: 6002, startedAt: at(100), model: "codex-model-1" };
    const fileA = writeRollout("codex-same-a", 1_100);
    const fileB = writeRollout("codex-same-b", 1_200);
    const activity = tracker([codexReviewer, second]);
    let results = await activity.poll();
    expect(results.get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    expect(results.get(second.key)).toEqual({ linkedBy: "none" });

    writeEntireState(sandbox.commonDir, { sessionId: "codex-same-b", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: fileB, ownerPid: 5003, ownerStartOffsetMs: 500, offsetMs: 2_300 });
    writeEntireState(sandbox.commonDir, { sessionId: "codex-same-a", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: fileA, ownerPid: 6002, ownerStartOffsetMs: 150, offsetMs: 2_400 });
    results = await activity.poll();
    expect(results.get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: fileB });
    expect(results.get(second.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: fileA });
  });

  it("reads Codex session files no more than its budget allows, and unchanged ones only once", async () => {
    // Files whose head never gets final (no model yet), all candidates by name and age.
    for (let n = 0; n < 60; n += 1) {
      const filePath = rolloutPath(sandbox.codexHome, RUN_START + 1_100, `codex-partial-${n}`);
      writeJsonl(filePath, codexStart({ threadId: `codex-partial-${n}`, cwd: sandbox.checkout, offsetMs: 1_100 }).slice(0, 2));
    }
    let headReads = 0;
    const counting = { ...nodeActivityFs, read: (file: string, position: number, length: number) => {
      if (position === 0 && file.includes("codex-partial")) headReads += 1;
      return nodeActivityFs.read(file, position, length);
    } };
    const activity = tracker([codexReviewer], { fs: counting });
    await activity.poll();
    expect(headReads).toBe(32);
    await activity.poll();
    expect(headReads).toBe(60);
    await activity.poll();
    expect(headReads).toBe(60);
  });

  it("drops a session file link, and its activity, when Entire records another owner for it", async () => {
    const filePath = writeRollout("codex-claimed", 1_100);
    appendJsonl(filePath, [codexItem(1_500, { type: "reasoning", summary: [] })]);
    const activity = tracker([codexReviewer]);
    const first = (await activity.poll()).get(codexReviewer.key);
    expect(first).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
    expect(first?.activity?.summary).toBe("Thinking");

    writeEntireState(sandbox.commonDir, { sessionId: "codex-claimed", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: filePath, ownerPid: 9999, ownerStartOffsetMs: 600, offsetMs: 2_300 });
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("revises a session file link when an equally good competitor appears", async () => {
    writeRollout("codex-first", 1_100);
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-first" });
    writeRollout("codex-second", 1_200);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("links from session files only after reading all of them, so a competitor is never missed", async () => {
    const match = writeRollout("codex-match", 1_100);
    setMtime(match, RUN_START + 5_000);
    for (let n = 0; n < 31; n += 1) {
      const filler = writeRollout(`codex-elsewhere-${n}`, 1_100, { cwd: "/tmp/example-other-repo" });
      setMtime(filler, RUN_START + 4_000);
    }
    // Read last: the oldest of the recent files.
    const competitor = writeRollout("codex-competitor", 1_150);
    setMtime(competitor, RUN_START + 3_000);

    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("links once the pass over all session files is complete", async () => {
    const match = writeRollout("codex-match", 1_100);
    setMtime(match, RUN_START + 5_000);
    for (let n = 0; n < 32; n += 1) {
      const filler = writeRollout(`codex-elsewhere-${n}`, 1_100, { cwd: "/tmp/example-other-repo" });
      setMtime(filler, RUN_START + 4_000);
    }
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: match });
  });

  it("waits while an unfinished session file could still be a competitor", async () => {
    writeRollout("codex-ready", 1_100);
    // Session metadata only, no model yet: a slow first response.
    const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
    const unfinishedStart = codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150, model: "codex-model-2" });
    writeJsonl(unfinished, unfinishedStart.slice(0, 2));
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    // Once it stops changing it competes with an unknown model, and the matching model wins.
    clock += 31_000;
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-ready" });
    // Its model turns out to be another one: the link stands.
    appendJsonl(unfinished, unfinishedStart.slice(2));
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-ready" });
  });

  it("does not pick the session that has a model over an equally close one without, when the reviewer's model is unknown", async () => {
    const reviewer: ReviewerProcessInfo = { ...codexReviewer, model: undefined };
    writeRollout("codex-with-model", 1_100);
    const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_200, "codex-without-model");
    writeJsonl(unfinished, codexStart({ threadId: "codex-without-model", cwd: sandbox.checkout, offsetMs: 1_200 }).slice(0, 2));
    const activity = tracker([reviewer]);
    expect((await activity.poll()).get(reviewer.key)).toEqual({ linkedBy: "none" });
    clock += 31_000;
    expect((await activity.poll()).get(reviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("does not link a reviewer to another exec session before that session names its model", async () => {
    // Another `codex exec` in this checkout with a slow first response: no model yet.
    const other = rolloutPath(sandbox.codexHome, RUN_START + 1_100, "codex-other-exec");
    const otherStart = codexStart({ threadId: "codex-other-exec", cwd: sandbox.checkout, offsetMs: 1_100, model: "codex-model-2" });
    writeJsonl(other, otherStart.slice(0, 2));
    const activity = tracker([codexReviewer]);
    for (let n = 0; n < 2; n += 1) {
      expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    }
    // It names another model, and the reviewer's own session appears.
    appendJsonl(other, otherStart.slice(2));
    const own = writeRollout("codex-own", 1_400);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-own", transcriptPath: own });
  });

  it("keeps a session file link that Entire corroborates while discovery is incomplete", async () => {
    const filePath = writeRollout("codex-corroborated", 1_100);
    // No owner, and too late to match by start time: only the file ties it to the reviewer.
    writeEntireState(sandbox.commonDir, { sessionId: "codex-corroborated", agentType: "Codex", worktreePath: sandbox.checkout, transcriptPath: filePath, offsetMs: 30_000 });
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-corroborated" });

    // A new file that does not say yet what it is makes the next pass incomplete.
    const unknown = rolloutPath(sandbox.codexHome, RUN_START + 1_300, "codex-not-yet");
    writeJsonl(unknown, [{ timestamp: at(1_300), type: "event_msg", payload: { type: "task_started" } }]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-corroborated" });
  });

  it("tells two Codex reviewers apart by model", async () => {
    const second: ReviewerProcessInfo = { key: "codex:codex-model-2", agent: "codex", pid: 6002, startedAt: at(100), model: "codex-model-2" };
    const fileB = writeRollout("codex-b", 1_050, { model: "codex-model-2" });
    const fileA = writeRollout("codex-a", 1_150, { model: "codex-model-1" });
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

  it("looks the commit under review up again until it is found", async () => {
    const match = writeRollout("codex-match", 1_100);
    writeRollout("codex-other-commit", 1_200, { commit: "2222222222222222222222222222222222222222" });
    let lookups = 0;
    const headCommit = async () => {
      lookups += 1;
      return lookups === 1 ? undefined : COMMIT;
    };
    const activity = tracker([codexReviewer], { headCommit });
    // Without the commit the two rollouts cannot be told apart.
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: match });
    await activity.poll();
    expect(lookups).toBe(2);
  });

  it("does not link a rollout that names no commit", async () => {
    const filePath = rolloutPath(sandbox.codexHome, RUN_START + 1_100, "codex-no-commit");
    const records = codexStart({ threadId: "codex-no-commit", cwd: sandbox.checkout, offsetMs: 1_100 }) as { payload: Record<string, unknown> }[];
    delete records[0]!.payload.git;
    writeJsonl(filePath, records);
    expect((await tracker([codexReviewer]).poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
  });

  it("reads a session file again when another file replaces it at the same path", async () => {
    const filePath = writeRollout("codex-replaced", 1_100);
    const before = statSync(filePath);
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });

    // Same size and time, another commit: only the new inode shows the change.
    const replacement = `${filePath}.new`;
    writeJsonl(replacement, codexStart({ threadId: "codex-replaced", cwd: sandbox.checkout, offsetMs: 1_100, commit: "2222222222222222222222222222222222222222" }));
    setMtime(replacement, before.mtimeMs);
    renameSync(replacement, filePath);
    const after = statSync(filePath);
    expect([after.size, after.mtimeMs]).toEqual([before.size, before.mtimeMs]);
    expect(after.ino).not.toBe(before.ino);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
  });

  describe("a session file link while a pass is incomplete", () => {
    const OTHER_COMMIT = "2222222222222222222222222222222222222222";

    /** Replaces the file with another commit's rollout and adds an unfinished file in the reviewer's window. */
    function replaceAndAddUnfinished(filePath: string, threadId: string) {
      const replacement = `${filePath}.new`;
      writeJsonl(replacement, codexStart({ threadId, cwd: sandbox.checkout, offsetMs: 1_100, commit: OTHER_COMMIT }));
      renameSync(replacement, filePath);
      const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
      writeJsonl(unfinished, codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150 }).slice(0, 2));
    }

    it("drops a file link when its file now names another commit", async () => {
      const filePath = writeRollout("codex-replaced", 1_100);
      const activity = tracker([codexReviewer]);
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
      replaceAndAddUnfinished(filePath, "codex-replaced");
      expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    });

    it("drops a file link Entire upgraded when its file now names another commit", async () => {
      const filePath = writeRollout("codex-upgraded", 1_100);
      const activity = tracker([{ ...codexReviewer, pid: undefined, descendantPids: undefined }]);
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });
      writeEntireState(sandbox.commonDir, { sessionId: "codex-upgraded", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 30_000 });
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: filePath });
      replaceAndAddUnfinished(filePath, "codex-upgraded");
      expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    });

    it("drops a file link when its file now names another model", async () => {
      const filePath = writeRollout("codex-model", 1_100);
      const activity = tracker([codexReviewer]);
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
      const replacement = `${filePath}.new`;
      writeJsonl(replacement, codexStart({ threadId: "codex-model", cwd: sandbox.checkout, offsetMs: 1_100, model: "codex-model-2" }));
      renameSync(replacement, filePath);
      const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
      writeJsonl(unfinished, codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150 }).slice(0, 2));
      expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    });

    it("keeps a file link whose file still matches while a pass is incomplete", async () => {
      const filePath = writeRollout("codex-steady", 1_100);
      const activity = tracker([codexReviewer]);
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
      appendJsonl(filePath, [codexItem(2_000, { type: "reasoning", summary: [] })]);
      const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
      writeJsonl(unfinished, codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150 }).slice(0, 2));
      const result = (await activity.poll()).get(codexReviewer.key);
      expect(result).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
      expect(result?.activity?.summary).toBe("Thinking");
    });

    it("drops a file link when its file now holds another session", async () => {
      const filePath = writeRollout("codex-first", 1_100);
      const activity = tracker([codexReviewer]);
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-first" });
      const replacement = `${filePath}.new`;
      writeJsonl(replacement, codexStart({ threadId: "codex-other", cwd: sandbox.checkout, offsetMs: 1_100 }));
      renameSync(replacement, filePath);
      const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
      writeJsonl(unfinished, codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150 }).slice(0, 2));
      expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    });
  });

  it("reads a session file head again after a failed read, even when the file did not change", async () => {
    const filePath = writeRollout("codex-flaky", 1_100);
    let failures = 1;
    const fs = {
      ...nodeActivityFs,
      read: async (file: string, position: number, length: number) => {
        if (file === filePath && failures > 0) {
          failures -= 1;
          throw new Error("EIO");
        }
        return nodeActivityFs.read(file, position, length);
      },
    };
    const activity = tracker([codexReviewer], { fs });
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-flaky" });
  });

  it("links a session file whose head stopped changing before it named a model", async () => {
    const filePath = rolloutPath(sandbox.codexHome, RUN_START + 1_100, "codex-quiet");
    writeJsonl(filePath, codexStart({ threadId: "codex-quiet", cwd: sandbox.checkout, offsetMs: 1_100 }).slice(0, 2));
    const activity = tracker([codexReviewer]);
    expect((await activity.poll()).get(codexReviewer.key)).toEqual({ linkedBy: "none" });
    clock += 31_000;
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic", sessionId: "codex-quiet" });
  });

  it("keeps a session file link Entire upgraded while a later pass is incomplete", async () => {
    const match = writeRollout("codex-thread-4", 1_100);
    const activity = tracker([{ ...codexReviewer, pid: undefined, descendantPids: undefined }]);
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "heuristic" });
    // Only the session id ties this record to the reviewer: no pid, and too late for its start.
    writeEntireState(sandbox.commonDir, { sessionId: "codex-thread-4", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 30_000 });
    expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", transcriptPath: match });

    // An unfinished file in the reviewer's window makes the next passes incomplete.
    const unfinished = rolloutPath(sandbox.codexHome, RUN_START + 1_150, "codex-unfinished");
    writeJsonl(unfinished, codexStart({ threadId: "codex-unfinished", cwd: sandbox.checkout, offsetMs: 1_150 }).slice(0, 2));
    for (let n = 0; n < 2; n += 1) {
      expect((await activity.poll()).get(codexReviewer.key)).toMatchObject({ linkedBy: "entire-session", sessionId: "codex-thread-4", transcriptPath: match });
    }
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

  it("reports nothing from a poll that was running when the tracker closed", async () => {
    const transcript = claudeTranscriptPath(sandbox.claudeHome, sandbox.checkout, "claude-closing");
    writeJsonl(transcript, claudeStart({ sessionId: "claude-closing", cwd: sandbox.checkout, offsetMs: 300 }));
    writeEntireState(sandbox.commonDir, { sessionId: "claude-closing", agentType: "Claude Code", worktreePath: sandbox.checkout, transcriptPath: transcript, ownerPid: 5001, offsetMs: 400 });
    let activity: ActivityTracker | undefined;
    const fs = {
      ...nodeActivityFs,
      readdir: async (dirPath: string) => {
        // The tracker closes while the poll reads Entire's session state.
        if (dirPath.endsWith("entire-sessions")) activity?.close();
        return nodeActivityFs.readdir(dirPath);
      },
    };
    activity = tracker([claudeReviewer], { fs });
    expect((await activity.poll()).size).toBe(0);
    expect((await activity.poll()).size).toBe(0);
  });

  it("never rejects, even when the reviewer list throws", async () => {
    const activity = tracker(() => {
      throw new Error("engine failure");
    });
    await expect(activity.poll()).resolves.toEqual(new Map());
  });
});

describe("createActivityTracker: Codex file names in other time zones", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  function writeNamedRollout(relative: string, threadId: string, startIso: string): string {
    const filePath = path.join(sandbox.codexHome, "sessions", relative.replace("ID", threadId));
    const start = Date.parse(startIso);
    writeJsonl(filePath, codexStart({ threadId, cwd: sandbox.checkout, offsetMs: start - RUN_START }));
    setMtime(filePath, start + 1_000);
    return filePath;
  }

  it("links a rollout started in the repeated daylight saving hour", async () => {
    process.env.TZ = "Europe/Amsterdam";
    // 02:30 local happens twice on 2026-10-25; this is the second one (CET, 01:30 UTC).
    const filePath = writeNamedRollout("2026/10/25/rollout-2026-10-25T02-30-00-ID.jsonl", "codex-dst", "2026-10-25T01:30:00.300Z");
    const reviewer: ReviewerProcessInfo = { ...codexReviewer, startedAt: "2026-10-25T01:29:59.800Z" };
    const activity = tracker([reviewer], { runStartedAt: "2026-10-25T01:29:59.500Z" });
    clock = Date.parse("2026-10-25T01:30:05Z");
    expect((await activity.poll()).get(reviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
  });

  it("links a rollout whose name and folder use another time zone than the daemon's", async () => {
    process.env.TZ = "UTC";
    // Written by a Codex process on Tokyo time: already the next day there.
    const filePath = writeNamedRollout("2026/03/05/rollout-2026-03-05T05-00-01-ID.jsonl", "codex-tokyo", "2026-03-04T20:00:01.000Z");
    const reviewer: ReviewerProcessInfo = { ...codexReviewer, startedAt: "2026-03-04T20:00:00.200Z" };
    const activity = tracker([reviewer], { runStartedAt: "2026-03-04T20:00:00.000Z" });
    clock = Date.parse("2026-03-04T20:00:10Z");
    expect((await activity.poll()).get(reviewer.key)).toMatchObject({ linkedBy: "heuristic", transcriptPath: filePath });
  });
});
