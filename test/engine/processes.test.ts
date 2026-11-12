import { describe, expect, it } from "vitest";
import {
  ProcessTree,
  classifyReviewChild,
  inspectReviewTree,
  isEntireReviewRun,
  parseElapsedSeconds,
  parseProcessList,
  programOf,
} from "../../server/engine/processes";

const NOW = Date.UTC(2026, 0, 2, 3, 10, 0);

/** A synthetic `ps -A -ww -o pid=,ppid=,etime=,args=` listing of a gate running a review. */
const PS_OUTPUT = [
  "    1     0 27-19:30:29 /sbin/launchd",
  " 4000     1    01:05:00 /bin/zsh -l",
  " 4001  4000       00:45 bun scripts/review-gate.ts run",
  " 4002  4001       00:44 entire review --profile quick --base 0123abc --prompt Review the parser change",
  " 4003  4002       00:43 /tmp/example-home/.local/bin/claude -p --output-format stream-json --verbose --append-system-prompt guard text --model model-a",
  " 4004  4003       00:42 entire hooks claude-code user-prompt-submit",
  " 4005  4002       00:43 node /tmp/example-home/.npm/bin/codex exec --skip-git-repo-check --json -c developer_instructions=guard --model model-b.1 -",
  " 4006  4005       00:43 /tmp/example-home/.npm/codex-darwin-arm64/bin/codex exec --skip-git-repo-check --json --model model-b.1 -",
  " 4007  4006       00:10 /tmp/example-home/.npm/codex-darwin-arm64/bin/codex-code-mode-host",
  " 4008  4002       00:01 git diff --stat 0123abc",
  " 5000  4000       00:05 entire review --list",
  "garbage line",
].join("\n");

describe("parseElapsedSeconds", () => {
  it.each([
    ["00:45", 45],
    ["01:05:00", 3900],
    ["27-19:30:29", 27 * 86_400 + 19 * 3600 + 30 * 60 + 29],
    ["  3:07 ", 187],
    ["soon", null],
  ])("parses %j", (value, seconds) => {
    expect(parseElapsedSeconds(value)).toBe(seconds);
  });
});

describe("parseProcessList", () => {
  it("reads pids, parents, start times and command lines", () => {
    const processes = parseProcessList(PS_OUTPUT, NOW);
    expect(processes).toHaveLength(11);
    expect(processes[3]).toEqual({
      pid: 4002,
      ppid: 4001,
      startedAtMs: NOW - 44_000,
      args: "entire review --profile quick --base 0123abc --prompt Review the parser change",
    });
  });
});

describe("process classification", () => {
  it("recognises review runs but not informational entire commands", () => {
    expect(isEntireReviewRun("entire review --profile quick")).toBe(true);
    expect(isEntireReviewRun("/opt/tools/bin/entire review")).toBe(true);
    expect(isEntireReviewRun("entire review --list")).toBe(false);
    expect(isEntireReviewRun("entire review --findings 20260102T030405")).toBe(false);
    expect(isEntireReviewRun("entire hooks claude-code stop")).toBe(false);
    expect(isEntireReviewRun("vim entire review")).toBe(false);
  });

  it("looks through script interpreters", () => {
    expect(programOf(["node", "/tmp/x/bin/codex", "exec"]).program).toBe("codex");
    expect(programOf(["node", "--no-warnings", "/tmp/x/cli.js", "-p"]).script).toBe("/tmp/x/cli.js");
    expect(programOf(["/usr/bin/entire", "review"]).rest).toEqual(["review"]);
  });

  it("classifies reviewers and the judge", () => {
    expect(classifyReviewChild("claude -p --model model-a")).toEqual({
      role: "reviewer",
      agent: "claude-code",
      model: "model-a",
    });
    expect(
      classifyReviewChild("claude --print --output-format json --model model-c --setting-sources  --tools  --strict-mcp-config"),
    ).toEqual({ role: "judge", agent: "claude-code", model: "model-c" });
    expect(classifyReviewChild("node /tmp/x/bin/codex exec --model=model-b.1 -")).toEqual({
      role: "reviewer",
      agent: "codex",
      model: "model-b.1",
    });
    expect(classifyReviewChild("node /tmp/x/node_modules/@anthropic-ai/claude-code/cli.js -p")).toEqual({
      role: "reviewer",
      agent: "claude-code",
      model: undefined,
    });
    expect(classifyReviewChild("/tmp/bin/entire-agent-local --model m")).toMatchObject({ agent: "local" });
    expect(classifyReviewChild("git diff --stat")).toBeNull();
    expect(classifyReviewChild("entire hooks claude-code stop")).toBeNull();
  });
});

describe("inspectReviewTree", () => {
  const tree = new ProcessTree(parseProcessList(PS_OUTPUT, NOW));

  it("finds entire review below a gate and its reviewers", () => {
    const observation = inspectReviewTree(tree, 4001);
    expect(observation.entire?.pid).toBe(4002);
    expect(observation.reviewers).toEqual([
      { pid: 4003, startedAtMs: NOW - 43_000, agent: "claude-code", model: "model-a", descendantPids: [4003, 4004] },
      {
        pid: 4005,
        startedAtMs: NOW - 43_000,
        agent: "codex",
        model: "model-b.1",
        descendantPids: [4005, 4006, 4007],
      },
    ]);
    expect(observation.judge).toBeUndefined();
    expect(observation.pids.sort()).toEqual([4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008]);
  });

  it("sees the judge once it runs", () => {
    const judging = new ProcessTree(
      parseProcessList(
        [
          " 4002     1   00:50 entire review --profile quick",
          " 4100  4002   00:02 claude --print --output-format json --model model-c --setting-sources  --tools  --strict-mcp-config",
        ].join("\n"),
        NOW,
      ),
    );
    const observation = inspectReviewTree(judging, 4002);
    expect(observation.reviewers).toEqual([]);
    expect(observation.judge).toMatchObject({ pid: 4100, agent: "claude-code", model: "model-c" });
  });

  it("reports nothing for a root that is gone or has not started entire yet", () => {
    expect(inspectReviewTree(tree, 9999)).toEqual({ reviewers: [], pids: [] });
    expect(inspectReviewTree(tree, 4000).entire?.pid).toBe(4002);
    const early = new ProcessTree(parseProcessList(" 4001     1   00:01 bun scripts/review-gate.ts run", NOW));
    expect(inspectReviewTree(early, 4001)).toEqual({ reviewers: [], pids: [4001] });
  });

  it("finds ancestors", () => {
    expect(tree.findAncestor(4006, (info) => isEntireReviewRun(info.args))?.pid).toBe(4002);
    expect(tree.findAncestor(5000, (info) => isEntireReviewRun(info.args))).toBeUndefined();
  });
});
