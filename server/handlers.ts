import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { type RepoLocation, resolveRepoRpc, rpcFailure } from "../shared/rpc";
import { RepoResolveError } from "./git";
import type { PaseoApi } from "./workspaces";

export interface HandlerDependencies {
  workspaceDirectory(paseo: PaseoApi, workspaceId: string): Promise<string | null>;
  resolveRepo(cwd: string): Promise<RepoLocation>;
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function notImplemented(feature: string) {
  return () => rpcFailure("not_implemented", `${feature} is not implemented yet.`);
}

export function createHandlers(dependencies: HandlerDependencies) {
  async function resolveRepo(
    input: RpcInput<typeof resolveRepoRpc>,
    { paseo }: PluginHandlerContext,
  ): Promise<RpcOutput<typeof resolveRepoRpc>> {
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

  // Filled in by the run engine. Each stub is checked against its contract where it is registered.
  return {
    resolveRepo,
    runChecks: notImplemented("Checking a workspace before a review"),
    startReview: notImplemented("Starting a review"),
    stopReview: notImplemented("Stopping a review"),
    listRuns: notImplemented("Listing review runs"),
    getRun: notImplemented("Reading a review run"),
    sendFindings: notImplemented("Sending findings to an agent"),
  };
}
