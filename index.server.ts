import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createActivityTracker } from "./server/activity";
import { createReviewEngine } from "./server/engine/create";
import { FindingsService } from "./server/findings";
import { resolveRepo } from "./server/git";
import { createHandlers } from "./server/handlers";
import { PanelStateBuilder } from "./server/panel-state";
import { RepoLabels, inspectRepo } from "./server/repo-info";
import { TimelinePublisher } from "./server/timeline";
import { type PaseoApi, workspaceDirectory } from "./server/workspaces";
import {
  gateStatusRpc,
  getRunDetailRpc,
  getRunRpc,
  inspectRepoRpc,
  listRunsRpc,
  panelStateRpc,
  previewFindingsRpc,
  resolveRepoRpc,
  runChecksRpc,
  sendFindingsRpc,
  startReviewRpc,
  stopReviewRpc,
} from "./shared/rpc";
import { entireSettings, repoSettingsFor } from "./shared/settings";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(entireSettings);
  let paseo: PaseoApi | undefined;
  const requirePaseo = (): PaseoApi => {
    if (!paseo) throw new Error("The Paseo connection is not available yet.");
    return paseo;
  };
  const engine = createReviewEngine({ settings, paseo: () => paseo, createActivityTracker });
  const labels = new RepoLabels();

  async function readSettings() {
    const state = await settings.read();
    return state.status === "ready"
      ? ({ ok: true, settings: state.values } as const)
      : ({ ok: false, error: state.error } as const);
  }

  const findings = new FindingsService({
    getRun: (runId) => engine.getRun(runId),
    getRunDetail: (runId) => engine.getRunDetail(runId),
    gateStatus: (workspaceId) => engine.gateStatus(workspaceId, false),
    async repoLabel(run) {
      const read = await readSettings();
      const saved = read.ok ? repoSettingsFor(read.settings, run.repoKey)?.label : undefined;
      return saved || labels.get(run.repoKey);
    },
    now: () => new Date(),
  });

  const timeline = new TimelinePublisher({
    getRun(runId) {
      const found = engine.getRun(runId);
      return found.ok ? found.run : undefined;
    },
    async append(agentId, item) {
      await requirePaseo().agents.ref(agentId).timeline.append({ type: "plugin", ...item, data: item.data as never });
    },
    now: Date.now,
  });

  const panel = new PanelStateBuilder({
    workspaceDirectory: (workspaceId) => workspaceDirectory(requirePaseo(), workspaceId),
    resolveRepo,
    readSettings,
    listRuns: (workspaceId) => engine.listRuns(workspaceId),
    repoLabel: (repoKey) => labels.get(repoKey),
    sentFor: (runIds) => findings.sentFor(runIds),
    now: Date.now,
  });

  const handlers = createHandlers({
    workspaceDirectory,
    resolveRepo,
    engine,
    usePaseo: (api) => {
      paseo = api;
    },
    panelState: (workspaceId, since) => panel.build(workspaceId, since),
    findings,
    trackTimeline: (run) => timeline.track(run),
    inspectRepo: (path) => inspectRepo(path, resolveRepo, labels),
  });
  server.handle(resolveRepoRpc, handlers.resolveRepo);
  server.handle(inspectRepoRpc, handlers.inspectRepo);
  server.handle(runChecksRpc, handlers.runChecks);
  server.handle(startReviewRpc, handlers.startReview);
  server.handle(stopReviewRpc, handlers.stopReview);
  server.handle(listRunsRpc, handlers.listRuns);
  server.handle(getRunRpc, handlers.getRun);
  server.handle(getRunDetailRpc, handlers.getRunDetail);
  server.handle(gateStatusRpc, handlers.gateStatus);
  server.handle(panelStateRpc, handlers.panelState);
  server.handle(sendFindingsRpc, handlers.sendFindings);
  server.handle(previewFindingsRpc, handlers.previewFindings);

  return () => {
    // Running reviews keep running; after a reload they are detected as outside runs.
    timeline.dispose();
    engine.dispose();
  };
}
