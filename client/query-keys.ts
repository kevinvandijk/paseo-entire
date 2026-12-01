/** The root of every query key this plugin uses in the installation's React Query cache. */
export const QUERY_ROOT = "entire-reviews";

/** Query keys for results that depend on a repository's settings: new settings, new entries. */
export function settingsQueryKey(kind: "checks" | "gate", workspaceId: string, signature: string | undefined) {
  return [QUERY_ROOT, kind, workspaceId, signature ?? "none"] as const;
}

/**
 * Whether a fetch for these settings must bypass the daemon's cache: the settings changed since
 * the last fetch (the daemon may hold a result for the same command run with other settings).
 */
export function settingsChanged(previous: string | undefined, next: string | undefined): boolean {
  return previous !== undefined && previous !== next;
}
