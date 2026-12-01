import type { PluginClientContext } from "@getpaseo/plugin/client";

/**
 * A small client-side store. Panels and settings screens take no params in Paseo 0.15, so a run
 * to show ("Open in panel") and a folder to set up ("Set up this repository") travel through
 * here, and components reach the client's `openPanel` and `openSettings` through it.
 */

let client: PluginClientContext | null = null;

export function setClient(value: PluginClientContext | null): void {
  client = value;
}

export function getClient(): PluginClientContext | null {
  return client;
}

type Listener = () => void;

function emitter() {
  const listeners = new Set<Listener>();
  return {
    subscribe(listener: Listener): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit(): void {
      for (const listener of [...listeners]) listener();
    },
  };
}

export interface FocusRequest {
  runId: string;
  /** Increases with every request, so each panel handles a request once. */
  seq: number;
  atMs: number;
}

/** A panel opened by the request mounts a moment later; older requests are ignored. */
export const FOCUS_REQUEST_TTL_MS = 15_000;

const focusRequests = new Map<string, FocusRequest>();
const focusEvents = emitter();
let focusSeq = 0;

/** Asks the workspace's panels to show a run. Every mounted (or soon mounted) panel sees it. */
export function requestRunFocus(workspaceId: string, runId: string, nowMs = Date.now()): void {
  focusSeq += 1;
  focusRequests.set(workspaceId, { runId, seq: focusSeq, atMs: nowMs });
  focusEvents.emit();
}

/**
 * The latest request for a workspace that a panel has not handled yet: each panel passes the
 * last sequence number it handled. Requests are not consumed, so two panels of one workspace
 * (Explorer and a tab) both see it.
 */
export function pendingRunFocus(workspaceId: string, handledSeq: number, nowMs = Date.now()): FocusRequest | undefined {
  const request = focusRequests.get(workspaceId);
  if (!request || request.seq <= handledSeq || nowMs - request.atMs > FOCUS_REQUEST_TTL_MS) return undefined;
  return request;
}

export const subscribeRunFocus = focusEvents.subscribe;

/**
 * Review starts, per workspace. The slash command and the Command Center item start reviews
 * outside the panel; a start tells the workspace's panels to refetch right away and to poll at
 * the active rate for a short while, so the new run shows without waiting for an idle poll.
 */
export const RUN_START_BOOST_MS = 30_000;

const runStarts = new Map<string, number>();
const runStartEvents = emitter();

export function noteRunStarted(workspaceId: string, nowMs = Date.now()): void {
  runStarts.set(workspaceId, nowMs);
  runStartEvents.emit();
}

/** When the latest review start in the workspace was noted, if one was. */
export function lastRunStart(workspaceId: string): number | undefined {
  return runStarts.get(workspaceId);
}

export const subscribeRunStarts = runStartEvents.subscribe;

let setupRequest: string | null = null;
const setupEvents = emitter();

/** Asks the settings screen to open its add form for this folder. */
export function requestSetup(directory: string): void {
  setupRequest = directory;
  setupEvents.emit();
}

export function takeSetup(): string | null {
  const value = setupRequest;
  setupRequest = null;
  return value;
}

export const subscribeSetup = setupEvents.subscribe;

/** Opens the panel in the Explorer, so the agent chat stays visible beside it. */
export function openReviewsPanel(workspaceId: string, runId?: string): void {
  if (runId) requestRunFocus(workspaceId, runId);
  client?.openPanel(PANEL_ID, { workspaceId, location: "explorer" });
}

export function openRepoSettings(directory?: string): void {
  if (directory) requestSetup(directory);
  client?.openSettings(SETTINGS_SCREEN_ID);
}

export const PANEL_ID = "reviews";
export const SETTINGS_SCREEN_ID = "repos";
