import { createHash } from "node:crypto";
import path from "node:path";
import { formatCommandLine } from "../shared/command-line";
import type { PanelRepo, PanelState, SentFindings } from "../shared/panel";
import { type RepoLocation, type RpcFailure, rpcFailure } from "../shared/rpc";
import type { RunState } from "../shared/run-state";
import { type EntireSettings, baseReviewArgv, repoSettingsFor } from "../shared/settings";
import { RepoResolveError } from "./git";

export interface PanelStateDependencies {
  workspaceDirectory(workspaceId: string): Promise<string | null>;
  resolveRepo(directory: string): Promise<RepoLocation>;
  readSettings(): Promise<{ ok: true; settings: EntireSettings } | { ok: false; error: string }>;
  listRuns(workspaceId: string): Promise<{ ok: true; runs: RunState[] } | RpcFailure>;
  repoLabel(repoKey: string): Promise<string>;
  sentFor(runIds: readonly string[]): Record<string, SentFindings[]>;
  now(): number;
}

/** Where a workspace's checkout is, looked up again after this long. */
const LOCATION_CACHE_MS = 30_000;

export type PanelStateReply = { ok: true; version: string; state?: PanelState } | RpcFailure;

/** A short hash of one repository's settings, to key results that depend on them. */
export function settingsSignature(entry: unknown): string {
  return createHash("sha1").update(JSON.stringify(entry ?? null)).digest("hex").slice(0, 12);
}

/** A stable hash of the state, so an unchanged poll answers with the version alone. */
export function stateVersion(state: PanelState): string {
  return createHash("sha1").update(JSON.stringify(state)).digest("hex").slice(0, 16);
}

/** Builds the panel's state for a workspace. */
export class PanelStateBuilder {
  private readonly locations = new Map<string, { atMs: number; location: RepoLocation | "not-git" }>();

  constructor(private readonly deps: PanelStateDependencies) {}

  async build(workspaceId: string, since?: string): Promise<PanelStateReply> {
    const location = await this.locate(workspaceId);
    if (typeof location === "object" && "ok" in location) return location;

    const settings = await this.deps.readSettings();
    if (!settings.ok) return rpcFailure("invalid_settings", `The plugin settings are invalid: ${settings.error}`);

    let repo: PanelRepo;
    if (location === "not-git") {
      const directory = await this.deps.workspaceDirectory(workspaceId).catch(() => null);
      repo = {
        status: "not-git",
        label: directory ? path.basename(directory) : "",
        hasStatusCommand: false,
        takesExtraPrompt: false,
      };
    } else {
      const entry = repoSettingsFor(settings.settings, location.key);
      const label = entry?.label || (await this.deps.repoLabel(location.key));
      repo = entry
        ? {
            status: "configured",
            key: location.key,
            signature: settingsSignature(entry),
            label,
            checkout: location.toplevel,
            mode: entry.mode,
            ...(entry.profile ? { profile: entry.profile } : {}),
            ...(entry.mode === "profile" || entry.command ? { command: formatCommandLine(baseReviewArgv(entry)) } : {}),
            hasStatusCommand: entry.statusCommand !== undefined,
            ...(entry.statusCommand ? { statusCommand: formatCommandLine(entry.statusCommand) } : {}),
            ...(entry.markerFile ? { markerFile: entry.markerFile } : {}),
            takesExtraPrompt: entry.mode === "profile",
          }
        : {
            status: "unconfigured",
            key: location.key,
            label,
            checkout: location.toplevel,
            hasStatusCommand: false,
            takesExtraPrompt: false,
          };
    }

    let runs: RunState[] = [];
    if (location !== "not-git") {
      const listed = await this.deps.listRuns(workspaceId);
      if (!listed.ok) return listed;
      runs = listed.runs;
    }
    const state: PanelState = {
      repo,
      runs: runs.map(({ outputTail: _outputTail, ...run }) => run),
      sent: this.deps.sentFor(runs.map((run) => run.id)),
    };
    const version = stateVersion(state);
    return since === version ? { ok: true, version } : { ok: true, version, state };
  }

  private async locate(workspaceId: string): Promise<RepoLocation | "not-git" | RpcFailure> {
    const nowMs = this.deps.now();
    const cached = this.locations.get(workspaceId);
    if (cached && nowMs - cached.atMs < LOCATION_CACHE_MS) return cached.location;
    let directory: string | null;
    try {
      directory = await this.deps.workspaceDirectory(workspaceId);
    } catch (error) {
      return rpcFailure("workspace_not_found", `Could not look up the workspace: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (directory === null) return rpcFailure("workspace_not_found", `Workspace ${workspaceId} was not found.`);
    let location: RepoLocation | "not-git";
    try {
      location = await this.deps.resolveRepo(directory);
    } catch (error) {
      if (error instanceof RepoResolveError && error.code === "not_a_git_repo") location = "not-git";
      else if (error instanceof RepoResolveError) return rpcFailure(error.code, error.message);
      else return rpcFailure("internal", error instanceof Error ? error.message : String(error));
    }
    this.locations.set(workspaceId, { atMs: nowMs, location });
    return location;
  }
}
