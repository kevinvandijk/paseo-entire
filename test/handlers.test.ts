import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { describe, expect, it } from "vitest";
import { RepoResolveError } from "../server/git";
import { type HandlerDependencies, createHandlers } from "../server/handlers";
import {
  type RepoLocation,
  getRunRpc,
  listRunsRpc,
  resolveRepoRpc,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "../shared/rpc";

const context = { paseo: {} } as unknown as PluginHandlerContext;

const location: RepoLocation = {
  key: "/tmp/example-repo",
  toplevel: "/tmp/example-repo-feature",
  gitDir: "/tmp/example-repo/.git/worktrees/example-repo-feature",
  commonDir: "/tmp/example-repo/.git",
  isWorktree: true,
};

function handlersWith(overrides: Partial<HandlerDependencies> = {}) {
  const resolved: string[] = [];
  const handlers = createHandlers({
    workspaceDirectory: async (_paseo, workspaceId) =>
      workspaceId === "ws-example" ? "/tmp/example-repo-feature" : null,
    resolveRepo: async (cwd) => {
      resolved.push(cwd);
      return location;
    },
    ...overrides,
  });
  return { handlers, resolved };
}

describe("repo.resolve handler", () => {
  it("resolves a workspace through its directory", async () => {
    const { handlers, resolved } = handlersWith();
    const output = await handlers.resolveRepo({ workspaceId: "ws-example" }, context);
    expect(resolveRepoRpc.output.parse(output)).toEqual({ ok: true, repo: location });
    expect(resolved).toEqual(["/tmp/example-repo-feature"]);
  });

  it("resolves a path typed in the settings screen", async () => {
    const { handlers, resolved } = handlersWith();
    await handlers.resolveRepo({ path: "/tmp/example-repo-feature/src" }, context);
    expect(resolved).toEqual(["/tmp/example-repo-feature/src"]);
  });

  it("reports an unknown workspace", async () => {
    const { handlers, resolved } = handlersWith();
    const output = await handlers.resolveRepo({ workspaceId: "ws-missing" }, context);
    expect(output).toMatchObject({ ok: false, error: { code: "workspace_not_found" } });
    expect(resolved).toEqual([]);
  });

  it("reports a failing workspace lookup", async () => {
    const { handlers } = handlersWith({
      workspaceDirectory: async () => {
        throw new Error("connection closed");
      },
    });
    const output = await handlers.resolveRepo({ workspaceId: "ws-example" }, context);
    expect(output).toEqual({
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
    const output = await handlers.resolveRepo({ path: "/tmp/example-dir" }, context);
    expect(resolveRepoRpc.output.parse(output)).toEqual({
      ok: false,
      error: { code: "not_a_git_repo", message: "/tmp/example-dir is not inside a git checkout." },
    });
  });
});

describe("handlers that later tickets implement", () => {
  it("return typed not-implemented failures", async () => {
    const { handlers } = handlersWith();
    const cases = [
      [runChecksRpc, handlers.runChecks],
      [startReviewRpc, handlers.startReview],
      [stopReviewRpc, handlers.stopReview],
      [listRunsRpc, handlers.listRuns],
      [getRunRpc, handlers.getRun],
      [sendFindingsRpc, handlers.sendFindings],
    ] as const;
    for (const [contract, handler] of cases) {
      const output = contract.output.parse(await handler());
      expect(output).toMatchObject({ ok: false, error: { code: "not_implemented" } });
    }
  });
});
