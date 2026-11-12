import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  type RepoLocation,
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  listRunsRpc,
  resolveRepoRpc,
  rpcFailure,
  runChecksRpc,
  startReviewRpc,
  stopReviewRpc,
} from "../shared/rpc";
import type { ReviewEngine } from "./engine/engine";
import { RepoResolveError } from "./git";
import type { PaseoApi } from "./workspaces";

export type ReviewEnginePort = Pick<
  ReviewEngine,
  "start" | "stop" | "listRuns" | "getRun" | "getRunDetail" | "runChecks" | "gateStatus"
>;

export interface HandlerDependencies {
  workspaceDirectory(paseo: PaseoApi, workspaceId: string): Promise<string | null>;
  resolveRepo(cwd: string): Promise<RepoLocation>;
  engine: ReviewEnginePort;
  /** Receives the handler's Paseo API, which lives as long as the plugin process. */
  usePaseo?(paseo: PaseoApi): void;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notImplemented(feature: string) {
  return () => rpcFailure("not_implemented", `${feature} is not implemented yet.`);
}

/** Runs a handler and turns unexpected errors into typed `internal` failures. */
function guarded<Input, Output>(
  name: string,
  handler: (input: Input) => Promise<Output> | Output,
): (input: Input) => Promise<Output | ReturnType<typeof rpcFailure>> {
  return async (input) => {
    try {
      return await handler(input);
    } catch (error) {
      console.error(`${name} failed`, error);
      return rpcFailure("internal", describe(error));
    }
  };
}

export function createHandlers(dependencies: HandlerDependencies) {
  const { engine } = dependencies;

  function withPaseo<Input, Output>(handler: (input: Input) => Output) {
    return (input: Input, context: PluginHandlerContext) => {
      dependencies.usePaseo?.(context.paseo);
      return handler(input);
    };
  }

  async function resolveRepo(
    input: RpcInput<typeof resolveRepoRpc>,
    { paseo }: PluginHandlerContext,
  ): Promise<RpcOutput<typeof resolveRepoRpc>> {
    dependencies.usePaseo?.(paseo);
    let directory: string;
    if ("workspaceId" in input) {
      let found: string | null;
      try {
        found = await dependencies.workspaceDirectory(paseo, input.workspaceId);
      } catch (error) {
        return rpcFailure("workspace_not_found", `Could not look up the workspace: ${describe(error)}`);
      }
      if (found === null) {
        return rpcFailure("workspace_not_found", `Workspace ${input.workspaceId} was not found.`);
      }
      directory = found;
    } else {
      directory = input.path;
    }

    try {
      return { ok: true, repo: await dependencies.resolveRepo(directory) };
    } catch (error) {
      if (error instanceof RepoResolveError) return rpcFailure(error.code, error.message);
      console.error("Resolving a repository failed", error);
      return rpcFailure("internal", describe(error));
    }
  }

  return {
    resolveRepo,
    runChecks: withPaseo(
      guarded("checks.run", (input: RpcInput<typeof runChecksRpc>) =>
        engine.runChecks(input.workspaceId, input.refresh ?? false),
      ),
    ),
    startReview: withPaseo(
      guarded("review.start", (input: RpcInput<typeof startReviewRpc>) => engine.start(input)),
    ),
    stopReview: withPaseo(
      guarded("review.stop", (input: RpcInput<typeof stopReviewRpc>) => engine.stop(input.runId)),
    ),
    listRuns: withPaseo(
      guarded("runs.list", (input: RpcInput<typeof listRunsRpc>) => engine.listRuns(input.workspaceId)),
    ),
    getRun: withPaseo(guarded("runs.get", (input: RpcInput<typeof getRunRpc>) => engine.getRun(input.runId))),
    getRunDetail: withPaseo(
      guarded("runs.detail", (input: RpcInput<typeof getRunDetailRpc>) => engine.getRunDetail(input.runId)),
    ),
    gateStatus: withPaseo(
      guarded("gate.status", (input: RpcInput<typeof gateStatusRpc>) =>
        engine.gateStatus(input.workspaceId, input.refresh ?? false),
      ),
    ),
    // Comes with the review panel.
    sendFindings: notImplemented("Sending findings to an agent"),
  };
}
