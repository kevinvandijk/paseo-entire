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

const focusRequests = new Map<string, string>();
const focusEvents = emitter();

/** Asks the workspace's panel to show a run. */
export function requestRunFocus(workspaceId: string, runId: string): void {
  focusRequests.set(workspaceId, runId);
  focusEvents.emit();
}

/** The run the panel should show, once. */
export function takeRunFocus(workspaceId: string): string | undefined {
  const runId = focusRequests.get(workspaceId);
  focusRequests.delete(workspaceId);
  return runId;
}

export const subscribeRunFocus = focusEvents.subscribe;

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
