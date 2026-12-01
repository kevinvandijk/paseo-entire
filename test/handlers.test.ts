import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { RepoResolveError } from "../server/git";
import { type HandlerDependencies, type ReviewEnginePort, createHandlers } from "../server/handlers";
import {
  type RepoLocation,
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  listRunsRpc,
  resolveRepoRpc,
  rpcFailure,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "../shared/rpc";

const paseo = { marker: "paseo-api" };
const context = { paseo } as unknown as PluginHandlerContext;

const location: RepoLocation = {
  key: "/tmp/example-repo",
  toplevel: "/tmp/example-repo-feature",
  gitDir: "/tmp/example-repo/.git/worktrees/example-repo-feature",
  commonDir: "/tmp/example-repo/.git",
  isWorktree: true,
};

function fakeEngine(calls: unknown[][]): ReviewEnginePort {
  const record =
    (name: string, value: unknown) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return value as never;
    };
  return {
    start: record("start", Promise.resolve(rpcFailure("run_active", "busy"))),
    stop: record("stop", Promise.resolve(rpcFailure("not_supported", "outside"))),
    listRuns: record("listRuns", Promise.resolve({ ok: true, runs: [] })),
    getRun: record("getRun", rpcFailure("run_not_found", "gone")),
    getRunDetail: record("getRunDetail", { ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
    runChecks: record("runChecks", Promise.resolve({ ok: true, checks: [], checkedAt: "2026-01-02T03:04:05.000Z" })),
    gateStatus: record("gateStatus", Promise.resolve({ ok: true, gate: null })),
  };
}

function handlersWith(overrides: Partial<HandlerDependencies> = {}) {
  const resolved: string[] = [];
  const calls: unknown[][] = [];
  const seen: unknown[] = [];
  const handlers = createHandlers({
    workspaceDirectory: async (_paseo, workspaceId) =>
      workspaceId === "ws-example" ? "/tmp/example-repo-feature" : null,
    resolveRepo: async (cwd) => {
      resolved.push(cwd);
      return location;
    },
    engine: fakeEngine(calls),
    usePaseo: (api) => seen.push(api),
    ...overrides,
  });
  return { handlers, resolved, calls, seen };
}

describe("repo.resolve handler", () => {
  it("resolves a workspace through its directory", async () => {
    const { handlers, resolved, seen } = handlersWith();
    const output = await handlers.resolveRepo({ workspaceId: "ws-example" }, context);
    expect(resolveRepoRpc.output.parse(output)).toEqual({ ok: true, repo: location });
    expect(resolved).toEqual(["/tmp/example-repo-feature"]);
    expect(seen).toEqual([paseo]);
  });

  it("resolves a path typed in the settings screen", async () => {
    const { handlers, resolved } = handlersWith();
    await handlers.resolveRepo({ path: "/tmp/example-repo-feature/src" }, context);
    expect(resolved).toEqual(["/tmp/example-repo-feature/src"]);
  });

  it("reports an unknown workspace or a failing lookup", async () => {
    const { handlers, resolved } = handlersWith();
    expect(await handlers.resolveRepo({ workspaceId: "ws-missing" }, context)).toMatchObject({
      ok: false,
      error: { code: "workspace_not_found" },
    });
    expect(resolved).toEqual([]);
    const failing = handlersWith({
      workspaceDirectory: async () => {
        throw new Error("connection closed");
      },
    });
    expect(await failing.handlers.resolveRepo({ workspaceId: "ws-example" }, context)).toEqual({
      ok: false,
      error: { code: "workspace_not_found", message: "Could not look up the workspace: connection closed" },
    });
  });

  it("passes git errors through as typed failures", async () => {
    const { handlers } = handlersWith({
      resolveRepo: async () => {
        throw new RepoResolveError("not_a_git_repo", "/tmp/example-dir is not inside a git checkout.");
      },
    });
    expect(resolveRepoRpc.output.parse(await handlers.resolveRepo({ path: "/tmp/example-dir" }, context))).toEqual({
      ok: false,
      error: { code: "not_a_git_repo", message: "/tmp/example-dir is not inside a git checkout." },
    });
  });
});

describe("run handlers", () => {
  it("forward to the engine and hand it the Paseo API", async () => {
    const { handlers, calls, seen } = handlersWith();
    const outputs = [
      [runChecksRpc, await handlers.runChecks({ workspaceId: "ws-example", refresh: true }, context)],
      [startReviewRpc, await handlers.startReview({ workspaceId: "ws-example", extraPrompt: "Focus" }, context)],
      [stopReviewRpc, await handlers.stopReview({ runId: "run-1" }, context)],
      [listRunsRpc, await handlers.listRuns({ workspaceId: "ws-example" }, context)],
      [getRunRpc, await handlers.getRun({ runId: "run-1" }, context)],
      [getRunDetailRpc, await handlers.getRunDetail({ runId: "run-1" }, context)],
      [gateStatusRpc, await handlers.gateStatus({ workspaceId: "ws-example" }, context)],
    ] as const;
    for (const [contract, output] of outputs) expect(() => contract.output.parse(output)).not.toThrow();
    expect(calls).toEqual([
      ["runChecks", "ws-example", true],
      ["start", { workspaceId: "ws-example", extraPrompt: "Focus" }],
      ["stop", "run-1"],
      ["listRuns", "ws-example"],
      ["getRun", "run-1"],
      ["getRunDetail", "run-1"],
      ["gateStatus", "ws-example", false],
    ]);
    expect(seen).toHaveLength(7);
  });

  it("turn unexpected engine errors into internal failures", async () => {
    const calls: unknown[][] = [];
    const engine = fakeEngine(calls);
    engine.listRuns = async () => {
      throw new Error("ps exploded");
    };
    const { handlers } = handlersWith({ engine });
    expect(await handlers.listRuns({ workspaceId: "ws-example" }, context)).toEqual({
      ok: false,
      error: { code: "internal", message: "ps exploded" },
    });
  });

  it("reports sending findings as not implemented without a findings service", async () => {
    const { handlers } = handlersWith();
    expect(sendFindingsRpc.output.parse(await handlers.sendFindings({ runId: "run-1", agentId: "agent-1" }, context))).toMatchObject({
      ok: false,
      error: { code: "not_implemented" },
    });
  });

  it("sends findings through the findings service with the handler's Paseo API", async () => {
    const sends: unknown[] = [];
    const { handlers, seen } = handlersWith({
      findings: {
        compose: async () => ({ ok: true, text: "message" }),
        send: async (api, input) => {
          sends.push([api, input]);
          return { ok: true, agentId: input.agentId, sentAt: "2026-01-02T03:04:05.000Z" };
        },
      },
    });
    const output = await handlers.sendFindings({ runId: "run-1", agentId: "agent-1", consent: "interrupt" as const }, context);
    expect(sendFindingsRpc.output.parse(output)).toEqual({ ok: true, agentId: "agent-1", sentAt: "2026-01-02T03:04:05.000Z" });
    expect(sends).toEqual([[paseo, { runId: "run-1", agentId: "agent-1", consent: "interrupt" as const }]]);
    expect(seen).toContain(paseo);
  });

  it("reports whether the starting agent's timeline row went in", async () => {
    const run = { id: "run-1", startingAgentId: "agent-1" };
    const engine = fakeEngine([]);
    engine.start = async () => ({ ok: true, run }) as never;
    const { handlers } = handlersWith({ engine, trackTimeline: async () => "unavailable" });
    const output = await handlers.startReview({ workspaceId: "ws-example", startingAgentId: "agent-1" }, context);
    expect(output).toMatchObject({ ok: true, timelineRow: "unavailable" });
    const fromPanel = await handlers.startReview({ workspaceId: "ws-example" }, context);
    expect(fromPanel).not.toHaveProperty("timelineRow");
  });
});
