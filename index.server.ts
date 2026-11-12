import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createActivityTracker } from "./server/activity";
import { createReviewEngine } from "./server/engine/create";
import { resolveRepo } from "./server/git";
import { createHandlers } from "./server/handlers";
import { type PaseoApi, workspaceDirectory } from "./server/workspaces";
import {
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  listRunsRpc,
  resolveRepoRpc,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "./shared/rpc";
import { entireSettings } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(entireSettings);
  let paseo: PaseoApi | undefined;
  const engine = createReviewEngine({ settings, paseo: () => paseo, createActivityTracker });

  const handlers = createHandlers({
    workspaceDirectory,
    resolveRepo,
    engine,
    usePaseo: (api) => {
      paseo = api;
    },
  });
  server.handle(resolveRepoRpc, handlers.resolveRepo);
  server.handle(runChecksRpc, handlers.runChecks);
  server.handle(startReviewRpc, handlers.startReview);
  server.handle(stopReviewRpc, handlers.stopReview);
  server.handle(listRunsRpc, handlers.listRuns);
  server.handle(getRunRpc, handlers.getRun);
  server.handle(getRunDetailRpc, handlers.getRunDetail);
  server.handle(gateStatusRpc, handlers.gateStatus);
  server.handle(sendFindingsRpc, handlers.sendFindings);

  return () => {
    // Running reviews keep running; after a reload they are detected as outside runs.
    engine.dispose();
  };
}
