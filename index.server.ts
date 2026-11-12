import type { PluginServerContext } from "@getpaseo/plugin/server";
import { resolveRepo } from "./server/git";
import { createHandlers } from "./server/handlers";
import { workspaceDirectory } from "./server/workspaces";
import {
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
  server.registerSettings(entireSettings);

  const handlers = createHandlers({ workspaceDirectory, resolveRepo });
  server.handle(resolveRepoRpc, handlers.resolveRepo);
  server.handle(runChecksRpc, handlers.runChecks);
  server.handle(startReviewRpc, handlers.startReview);
  server.handle(stopReviewRpc, handlers.stopReview);
  server.handle(listRunsRpc, handlers.listRuns);
  server.handle(getRunRpc, handlers.getRun);
  server.handle(sendFindingsRpc, handlers.sendFindings);

  return () => {};
}
