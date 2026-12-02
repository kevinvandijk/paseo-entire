import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  type RepoInspection,
  type RepoLocation,
  type RpcFailure,
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  inspectRepoRpc,
  listRunsRpc,
  panelStateRpc,
  previewFindingsRpc,
  resolveRepoRpc,
  rpcFailure,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "../shared/rpc";
import type { RunState } from "../shared/run-state";
import type { FindingsService } from "./findings";
import type { PanelStateReply } from "./panel-state";
import type { ReviewEngine } from "./engine/engine";
import { RepoResolveError } from "./git";
import { testFault } from "./test-faults";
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
  /** The panel's polled state. */
  panelState?(workspaceId: string, since?: string): Promise<PanelStateReply>;
  findings?: Pick<FindingsService, "compose" | "send">;
  /** Keeps the starting agent's timeline row up to date; reports whether the first row went in. */
  trackTimeline?(run: RunState): Promise<"appended" | "unavailable" | "none">;
  inspectRepo?(path: string): Promise<{ ok: true; inspection: RepoInspection } | RpcFailure>;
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
    // The UI test harness's fault injection: inert unless its test daemon sets it up.
    const fault = testFault(name);
    if (fault?.delayMs) await new Promise((resolve) => setTimeout(resolve, fault.delayMs));
    if (fault?.failure) return rpcFailure(fault.failure.code, fault.failure.message);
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
      guarded("review.start", async (input: RpcInput<typeof startReviewRpc>): Promise<RpcOutput<typeof startReviewRpc>> => {
        const started = await engine.start(input);
        if (!started.ok || !input.startingAgentId || !dependencies.trackTimeline) return started;
        const row = await dependencies.trackTimeline(started.run).catch(() => "unavailable" as const);
        return row === "none" ? started : { ...started, timelineRow: row };
      }),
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
    sendFindings: (input: RpcInput<typeof sendFindingsRpc>, context: PluginHandlerContext) => {
      const findings = dependencies.findings;
      if (!findings) return notImplemented("Sending findings to an agent")();
      dependencies.usePaseo?.(context.paseo);
      return guarded("findings.send", (value: RpcInput<typeof sendFindingsRpc>) => findings.send(context.paseo, value))(input);
    },
    previewFindings: withPaseo(
      guarded("findings.preview", (input: RpcInput<typeof previewFindingsRpc>) => {
        if (!dependencies.findings) return notImplemented("Previewing findings")();
        return dependencies.findings.compose(input.runId, input.note);
      }),
    ),
    panelState: withPaseo(
      guarded("panel.state", (input: RpcInput<typeof panelStateRpc>) => {
        if (!dependencies.panelState) return notImplemented("The panel state")();
        return dependencies.panelState(input.workspaceId, input.since);
      }),
    ),
    inspectRepo: withPaseo(
      guarded("repo.inspect", (input: RpcInput<typeof inspectRepoRpc>) => {
        if (!dependencies.inspectRepo) return notImplemented("Inspecting a repository")();
        return dependencies.inspectRepo(input.path);
      }),
    ),
  };
}
