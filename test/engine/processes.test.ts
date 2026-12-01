import { describe, expect, it } from "vitest";
import {
  ProcessTree,
  classifyReviewChild,
  inspectReviewTree,
  isEntireReviewRun,
  listProcesses,
  parseProcessList,
  parseStartTime,
  programOf,
} from "../../server/engine/processes";

/** `ps` lstart as printed with TZ=UTC. */
function lstart(seconds: number): string {
  const date = new Date(Date.UTC(2026, 0, 2, 3, 9, seconds));
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][date.getUTCDay()];
  const time = [date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()]
    .map((part) => String(part).padStart(2, "0"))
    .join(":");
  return `${day} Jan ${String(date.getUTCDate()).padStart(2)} ${time} 2026`;
}
const AT = (seconds: number) => Date.UTC(2026, 0, 2, 3, 9, seconds);

/** A synthetic `ps -A -ww -o pid=,ppid=,lstart=,args=` listing of a gate running a review. */
const PS_OUTPUT = [
  `    1     0 ${lstart(0)}     /sbin/launchd`,
  ` 4000     1 ${lstart(1)}     /bin/zsh -l`,
  ` 4001  4000 ${lstart(15)}     bun scripts/review-gate.ts run`,
  ` 4002  4001 ${lstart(16)}     entire review --profile quick --base 0123abc --prompt Review the parser change`,
  ` 4003  4002 ${lstart(17)}     /tmp/example-home/.local/bin/claude -p --output-format stream-json --verbose --append-system-prompt guard text --model model-a`,
  ` 4004  4003 ${lstart(18)}     entire hooks claude-code user-prompt-submit`,
  ` 4005  4002 ${lstart(17)}     node /tmp/example-home/.npm/bin/codex exec --skip-git-repo-check --json -c developer_instructions=guard --model model-b.1 -`,
  ` 4006  4005 ${lstart(17)}     /tmp/example-home/.npm/codex-darwin-arm64/bin/codex exec --skip-git-repo-check --json --model model-b.1 -`,
  ` 4007  4006 ${lstart(50)}     /tmp/example-home/.npm/codex-darwin-arm64/bin/codex-code-mode-host`,
  ` 4008  4002 ${lstart(59)}     git diff --stat 0123abc`,
  ` 5000  4000 ${lstart(55)}     entire review --list`,
  "garbage line",
].join("\n");

describe("parseStartTime", () => {
  it("reads ps lstart as UTC, whatever Node's time zone is", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Amsterdam";
    try {
      expect(parseStartTime("Fri Jan  2 03:09:16 2026")).toBe(Date.UTC(2026, 0, 2, 3, 9, 16));
      expect(parseStartTime("Thu Nov 12 18:37:00 2026")).toBe(Date.UTC(2026, 10, 12, 18, 37, 0));
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
    expect(parseStartTime("yesterday")).toBeNull();
    expect(parseStartTime("Thu Foo 12 18:37:00 2026")).toBeNull();
  });
});

describe("parseProcessList", () => {
  it("reads pids, parents, start times and command lines", () => {
    const processes = parseProcessList(PS_OUTPUT);
    expect(processes).toHaveLength(11);
    expect(processes[3]).toEqual({
      pid: 4002,
      ppid: 4001,
      startedAtMs: AT(16),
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

  it("treats a listing flag set to false as a review run", () => {
    expect(isEntireReviewRun("entire review quick --list=false")).toBe(true);
    expect(isEntireReviewRun("entire review quick --list=true")).toBe(false);
    expect(isEntireReviewRun("entire review quick --list")).toBe(false);
  });

  it("treats option values and prompt text as data", () => {
    expect(isEntireReviewRun("entire review --profile quick --prompt Review --help handling")).toBe(true);
    expect(isEntireReviewRun("entire review --prompt --list the parser changes")).toBe(true);
    expect(isEntireReviewRun("entire review --base --list")).toBe(true);
    expect(isEntireReviewRun("entire review --profile quick --list")).toBe(false);
    expect(isEntireReviewRun("entire review --findings=20260102T030405")).toBe(false);
  });

  it("classifies a Codex judge, which runs without the user's config", () => {
    expect(classifyReviewChild("node /tmp/x/bin/codex exec --ignore-user-config --model model-c -")).toEqual({
      role: "judge",
      agent: "codex",
      model: "model-c",
    });
    expect(classifyReviewChild("node /tmp/x/bin/codex exec --json --model model-b -")).toMatchObject({ role: "reviewer" });
  });

  it("takes the last model, after any prompt text that mentions one", () => {
    expect(
      classifyReviewChild("claude -p --append-system-prompt use --model other with care --model model-a"),
    ).toMatchObject({ model: "model-a" });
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
  const tree = new ProcessTree(parseProcessList(PS_OUTPUT));

  it("finds entire review below a gate and its reviewers", () => {
    const observation = inspectReviewTree(tree, 4001);
    expect(observation.entire?.pid).toBe(4002);
    expect(observation.reviewers).toEqual([
      { pid: 4003, startedAtMs: AT(17), agent: "claude-code", model: "model-a", descendantPids: [4003, 4004] },
      {
        pid: 4005,
        startedAtMs: AT(17),
        agent: "codex",
        model: "model-b.1",
        descendantPids: [4005, 4006, 4007],
      },
    ]);
    expect(observation.judge).toBeUndefined();
    expect(observation.pids.sort()).toEqual([4001, 4002, 4003, 4004, 4005, 4006, 4007, 4008]);
    expect(observation.identities).toContainEqual({ pid: 4007, startedAtMs: AT(50) });
    expect(tree.isRunning({ pid: 4007, startedAtMs: AT(50) })).toBe(true);
    expect(tree.isRunning({ pid: 4007, startedAtMs: AT(49) })).toBe(false);
  });

  it("sees the judge once it runs", () => {
    const judging = new ProcessTree(
      parseProcessList(
        [
          ` 4002     1 ${lstart(10)} entire review --profile quick`,
          ` 4100  4002 ${lstart(58)} claude --print --output-format json --model model-c --setting-sources  --tools  --strict-mcp-config`,
        ].join("\n"),
      ),
    );
    const observation = inspectReviewTree(judging, 4002);
    expect(observation.reviewers).toEqual([]);
    expect(observation.judge).toMatchObject({ pid: 4100, agent: "claude-code", model: "model-c" });
  });

  it("reports nothing for a root that is gone or has not started entire yet", () => {
    expect(inspectReviewTree(tree, 9999)).toEqual({ reviewers: [], pids: [], identities: [] });
    expect(inspectReviewTree(tree, 4000).entire?.pid).toBe(4002);
    const early = new ProcessTree(parseProcessList(` 4001     1 ${lstart(59)} bun scripts/review-gate.ts run`));
    expect(inspectReviewTree(early, 4001)).toEqual({
      reviewers: [],
      pids: [4001],
      identities: [{ pid: 4001, startedAtMs: AT(59) }],
    });
  });

  it("trusts a root the caller launched as entire review, whatever its prompt says", () => {
    const launched = new ProcessTree(
      parseProcessList(
        [
          ` 7000     1 ${lstart(10)} entire review --profile quick --prompt Review --list output`,
          ` 7001  7000 ${lstart(11)} claude -p --model model-a`,
        ].join("\n"),
      ),
    );
    expect(inspectReviewTree(launched, 7000, { rootIsEntire: true }).reviewers).toHaveLength(1);
  });

  it("finds ancestors", () => {
    expect(tree.findAncestor(4006, (info) => isEntireReviewRun(info.args))?.pid).toBe(4002);
    expect(tree.findAncestor(5000, (info) => isEntireReviewRun(info.args))).toBeUndefined();
  });

  it("rejects a truncated process listing", async () => {
    const run = async () => ({
      exitCode: 0,
      signal: null,
      stdout: ` 1 0 ${lstart(0)} /sbin/launchd\n`,
      stderr: "",
      timedOut: false,
      aborted: false,
      truncated: true,
    });
    await expect(listProcesses(run)).rejects.toThrow(/incomplete/);
  });
});
