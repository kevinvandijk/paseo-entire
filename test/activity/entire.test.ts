import { writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EntireSessionStore,
  normalizeAgentName,
  ownerStartMs,
  parseEntireSession,
  parseEntireSessionList,
} from "../../server/activity/entire";
import { EntireLogWatcher } from "../../server/activity/entire-log";
import { nodeActivityFs } from "../../server/activity/fs";
import {
  RUN_START,
  appendJsonl,
  appendText,
  at,
  createSandbox,
  entireLogLine,
  entireLogPath,
  setMtime,
  writeEntireState,
  writeJsonl,
  type Sandbox,
} from "./fixtures";

let sandbox: Sandbox;
beforeEach(() => {
  sandbox = createSandbox();
});
afterEach(() => sandbox.cleanup());

describe("Entire session records", () => {
  it("normalizes agent names", () => {
    expect(normalizeAgentName("Claude Code")).toBe("claude-code");
    expect(normalizeAgentName("claude-code")).toBe("claude-code");
    expect(normalizeAgentName("Codex")).toBe("codex");
    expect(normalizeAgentName(undefined)).toBeUndefined();
  });

  it("parses a session state file", () => {
    const record = parseEntireSession(
      {
        session_id: "session-a",
        agent_type: "Codex",
        kind: "agent_review",
        phase: "ended",
        worktree_path: "/tmp/example-repo",
        transcript_path: "/tmp/example-home/.codex/sessions/x.jsonl",
        started_at: "2026-03-04T11:00:01.123456+01:00",
        ended_at: "2026-03-04T11:00:09+01:00",
        model_name: "codex-model-a",
        owner: { pid: 4242, start: "1772618400.5", host: "example-host" },
      },
      "state-file",
      undefined,
      "darwin",
    );
    expect(record).toEqual({
      sessionId: "session-a",
      agent: "codex",
      kind: "agent_review",
      phase: "ended",
      worktreePath: "/tmp/example-repo",
      transcriptPath: "/tmp/example-home/.codex/sessions/x.jsonl",
      ownerPid: 4242,
      ownerStartMs: 1772618400500,
      startedAtMs: Date.parse("2026-03-04T10:00:01.123Z"),
      endedAtMs: Date.parse("2026-03-04T10:00:09Z"),
      model: "codex-model-a",
      source: "state-file",
    });
    expect(parseEntireSession("nope", "state-file")).toBeUndefined();
    expect(parseEntireSession({ phase: "active" }, "state-file")).toBeUndefined();
  });

  it("reads the owner's start as a time only where Entire records one", () => {
    // macOS: wall-clock epoch seconds.
    expect(ownerStartMs("1772618400.5", "darwin")).toBe(1772618400500);
    expect(ownerStartMs(1772618400, "darwin")).toBe(1772618400000);
    // Too small to be a wall-clock start.
    expect(ownerStartMs("123456", "darwin")).toBeUndefined();
    // Linux: clock ticks since boot (`/proc/<pid>/stat`), not a time, whatever its size.
    expect(ownerStartMs("98765", "linux")).toBeUndefined();
    expect(ownerStartMs("1772618400", "linux")).toBeUndefined();
    const linux = parseEntireSession({ session_id: "s", owner: { pid: 4242, start: "98765" } }, "state-file", undefined, "linux");
    expect(linux).toMatchObject({ ownerPid: 4242, ownerStartMs: undefined });
  });

  it("parses the session list", () => {
    const list = parseEntireSessionList([
      { session_id: "session-b", agent: "Claude Code", status: "active", kind: "agent_review", worktree_path: "/tmp/example-repo", started_at: at(0) },
      "garbage",
      { no_id: true },
    ]);
    expect(list).toEqual([
      expect.objectContaining({ sessionId: "session-b", agent: "claude-code", phase: "active", source: "cli" }),
    ]);
    expect(parseEntireSessionList({ sessions: [{ session_id: "c" }] })).toHaveLength(1);
    expect(parseEntireSessionList(null)).toEqual([]);
  });
});

describe("EntireSessionStore", () => {
  const now = () => RUN_START + 10_000;

  it("reads sessions written during the run and skips older ones", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "fresh", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 500, modelFile: "codex-model-a\n" });
    const old = writeEntireState(sandbox.commonDir, { sessionId: "old", agentType: "Claude Code", worktreePath: sandbox.checkout, offsetMs: -3_600_000, kind: "" });
    setMtime(old, RUN_START - 3_600_000);
    writeFileSync(path.join(sandbox.commonDir, "entire-sessions", "broken.json"), "{ not json");

    const store = new EntireSessionStore(nodeActivityFs, sandbox.commonDir, RUN_START, undefined, now);
    const records = await store.scan({ allowCli: true });
    expect(records.map((record) => record.sessionId)).toEqual(["fresh"]);
    expect(records[0]).toMatchObject({ agent: "codex", model: "codex-model-a", kind: "agent_review" });

    // A later write to the old session does not bring it back; the fresh one is re-read.
    setMtime(old, RUN_START + 5_000);
    writeEntireState(sandbox.commonDir, { sessionId: "fresh", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 500, phase: "ended", endedOffsetMs: 9_000 });
    const again = await store.scan({ allowCli: true });
    expect(again.map((record) => [record.sessionId, record.phase])).toEqual([["fresh", "ended"]]);
  });

  it("reads a state file again after a failed read, even when the file did not change", async () => {
    writeEntireState(sandbox.commonDir, { sessionId: "flaky", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 500 });
    let failures = 1;
    const fs = {
      ...nodeActivityFs,
      read: async (filePath: string, position: number, length: number) => {
        if (filePath.endsWith("flaky.json") && failures > 0) {
          failures -= 1;
          throw new Error("EIO");
        }
        return nodeActivityFs.read(filePath, position, length);
      },
    };
    const store = new EntireSessionStore(fs, sandbox.commonDir, RUN_START, undefined, now);
    expect(await store.scan({ allowCli: false })).toEqual([]);
    expect((await store.scan({ allowCli: false })).map((record) => record.sessionId)).toEqual(["flaky"]);
  });

  it("falls back to the session list only when the state directory is missing", async () => {
    let calls = 0;
    let clock = RUN_START;
    const list = async () => {
      calls += 1;
      return [{ session_id: "listed", agent: "Codex", kind: "agent_review", worktree_path: sandbox.checkout, started_at: at(800) }];
    };
    const store = new EntireSessionStore(nodeActivityFs, sandbox.commonDir, RUN_START, list, () => clock);
    expect((await store.scan({ allowCli: true })).map((record) => record.sessionId)).toEqual(["listed"]);
    await store.scan({ allowCli: true });
    expect(calls).toBe(1);
    clock += 31_000;
    await store.scan({ allowCli: true });
    expect(calls).toBe(2);
    await store.scan({ allowCli: false });
    expect(calls).toBe(2);

    writeEntireState(sandbox.commonDir, { sessionId: "on-disk", agentType: "Codex", worktreePath: sandbox.checkout, offsetMs: 500 });
    clock += 31_000;
    expect((await store.scan({ allowCli: true })).map((record) => record.sessionId)).toEqual(["on-disk"]);
    expect(calls).toBe(2);
  });

  it("stops calling a missing Entire CLI", async () => {
    let calls = 0;
    let clock = RUN_START;
    const list = async () => {
      calls += 1;
      throw Object.assign(new Error("spawn entire ENOENT"), { code: "ENOENT" });
    };
    const store = new EntireSessionStore(nodeActivityFs, sandbox.commonDir, RUN_START, list, () => clock);
    expect(await store.scan({ allowCli: true })).toEqual([]);
    clock += 60_000;
    await store.scan({ allowCli: true });
    expect(calls).toBe(1);
  });
});

describe("EntireLogWatcher", () => {
  it("tracks lifecycle lines per session and ignores other lines", async () => {
    const log = entireLogPath(sandbox.checkout);
    const transcript = "/tmp/example-home/.claude/projects/-tmp-example-repo/session-a.jsonl";
    writeJsonl(log, [
      entireLogLine({ offsetMs: -7_200_000, sessionId: "session-old", msg: "session-start" }),
      { time: at(100), level: "INFO", msg: "redaction configured", component: "redaction", session_id: "parent-session" },
      entireLogLine({ offsetMs: 200, sessionId: "session-a", msg: "session-start", event: "SessionStart", sessionRef: transcript }),
      entireLogLine({ offsetMs: 300, sessionId: "session-a", msg: "turn-start", event: "TurnStart", sessionRef: transcript }),
      entireLogLine({ offsetMs: 310, sessionId: "session-a", msg: "phase transition", component: "session", event: "TurnStart", from: "idle", to: "active" }),
      entireLogLine({ offsetMs: 320, sessionId: "session-a", msg: "git hook backed up", component: "hooks" }),
    ], '{"time":"');
    const watcher = new EntireLogWatcher(nodeActivityFs, sandbox.checkout, RUN_START, () => RUN_START);
    await watcher.read();
    expect([...watcher.sessions.keys()]).toEqual(["session-a"]);
    expect(watcher.sessions.get("session-a")).toMatchObject({
      agent: "claude-code",
      transcriptPath: transcript,
      startedAtMs: RUN_START + 200,
      turnActive: true,
      endedAtMs: undefined,
    });

    appendText(log, `${at(5_000)}","msg":"turn-end","component":"lifecycle","agent":"claude-code","session_id":"session-a"}\n`);
    appendJsonl(log, [
      entireLogLine({ offsetMs: 5_100, sessionId: "session-a", msg: "session-end", event: "SessionEnd" }),
      entireLogLine({ offsetMs: 5_101, sessionId: "session-a", msg: "phase transition", component: "session", event: "SessionStop", from: "idle", to: "ended" }),
    ]);
    await watcher.read();
    expect(watcher.sessions.get("session-a")).toMatchObject({ turnActive: false, endedAtMs: RUN_START + 5_100 });
  });

  it("recognizes lifecycle events by name when the message wording changes", async () => {
    writeJsonl(entireLogPath(sandbox.checkout), [
      entireLogLine({ offsetMs: 200, sessionId: "session-b", msg: "started a session", event: "SessionStart", agent: "codex" }),
      entireLogLine({ offsetMs: 900, sessionId: "session-b", msg: "stopped", event: "SessionEnd", agent: "codex" }),
    ]);
    const watcher = new EntireLogWatcher(nodeActivityFs, sandbox.checkout, RUN_START, () => RUN_START);
    await watcher.read();
    expect(watcher.sessions.get("session-b")).toMatchObject({ agent: "codex", startedAtMs: RUN_START + 200, endedAtMs: RUN_START + 900 });
  });

  it("does nothing when the log is missing", async () => {
    const watcher = new EntireLogWatcher(nodeActivityFs, sandbox.checkout, RUN_START, () => RUN_START);
    await watcher.read();
    expect(watcher.sessions.size).toBe(0);
  });
});
