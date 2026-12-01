import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import type { PluginSettings } from "@getpaseo/plugin/server";
import { entireSettings } from "../../shared/settings";
import { resolveRepo } from "../git";
import { type PaseoApi, workspaceDirectory } from "../workspaces";
import type { ActivityTrackerFactory } from "./activity-port";
import { snapshotCheckout } from "./checkout";
import { runCommand } from "./command";
import { ReviewEngine, defaultRunId } from "./engine";
import { nodeFileReader } from "./entire-files";
import { resolveExecutable } from "./environment";
import { markerExists } from "./gate";
import { launchReview, signalProcess, sweepRunDirectories } from "./launcher";
import { createProcessCwdReader } from "./process-cwd";
import { createProcessStartReader, listProcesses } from "./processes";

/** The engine wired to the real system: processes, files, git and the plugin settings. */
export function createReviewEngine(options: {
  settings: PluginSettings<typeof entireSettings.schema>;
  paseo: () => PaseoApi | undefined;
  createActivityTracker?: ActivityTrackerFactory;
}): ReviewEngine {
  const now = () => new Date();
  const processStart = createProcessStartReader(runCommand);
  void sweepRunDirectories({
    // ps start times are whole seconds; the launch time was taken just before the spawn.
    isOwnerRunning: async (pid, launchedAtMs) => {
      const started = await processStart(pid);
      return started !== null && Math.abs(started - launchedAtMs) < 5_000;
    },
  }).catch(() => {});
  return new ReviewEngine({
    now,
    newRunId: defaultRunId,
    baseEnv: process.env,
    homeDir: homedir(),
    run: runCommand,
    launch: launchReview,
    listProcesses: () => listProcesses(runCommand),
    processStart,
    readProcessCwds: createProcessCwdReader(runCommand),
    async workspaceDirectory(workspaceId) {
      const paseo = options.paseo();
      if (!paseo) throw new Error("The Paseo connection is not available yet.");
      return workspaceDirectory(paseo, workspaceId);
    },
    resolveRepo,
    async readSettings() {
      const state = await options.settings.read();
      return state.status === "ready"
        ? { ok: true, settings: state.values }
        : { ok: false, error: state.error };
    },
    files: nodeFileReader,
    readFile: async (file) => {
      try {
        return await readFile(file, "utf8");
      } catch {
        return null;
      }
    },
    resolveExecutable,
    markerExists,
    snapshotCheckout: (cwd, signal) => snapshotCheckout(runCommand, cwd, { signal }),
    signal: signalProcess,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    createActivityTracker: options.createActivityTracker,
  });
}
