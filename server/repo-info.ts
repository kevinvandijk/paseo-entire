import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { type RepoInspection, type RepoLocation, type RpcFailure, rpcFailure } from "../shared/rpc";
import { RepoResolveError, gitEnvironment } from "./git";

const execFileAsync = promisify(execFile);

/**
 * `owner/name` from a git remote URL (`git@host:owner/name.git`, `https://host/owner/name`,
 * `ssh://git@host/owner/name.git`), else undefined.
 */
export function labelFromRemoteUrl(url: string): string | undefined {
  const trimmed = url.trim().replace(/\/+$/, "").replace(/\.git$/, "");
  const scp = /^[^/@\s]+@[^:/\s]+:(.+)$/.exec(trimmed);
  let pathPart: string | undefined;
  if (scp) {
    pathPart = scp[1];
  } else {
    try {
      pathPart = new URL(trimmed).pathname;
    } catch {
      return undefined;
    }
  }
  const segments = (pathPart ?? "").split("/").filter(Boolean);
  if (segments.length < 2) return undefined;
  const label = segments.slice(-2).join("/");
  return /^[\w.-]+\/[\w.-]+$/.test(label) ? label : undefined;
}

/** The repository's display label: its origin remote's `owner/name`, else its folder name. */
export async function repoLabel(repoKey: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", ["config", "--get", "remote.origin.url"], {
      cwd: repoKey,
      env: gitEnvironment(),
      timeout: 5_000,
      maxBuffer: 64 * 1024,
      encoding: "utf8",
    });
    const label = labelFromRemoteUrl(stdout);
    if (label) return label;
  } catch {
    // No remote, or not readable: fall back to the folder name.
  }
  return path.basename(repoKey) || repoKey;
}

/** Profile names in Entire's `review_profiles`: an object keyed by name, or a list of `{ name }`. */
export function profilesFromSettings(json: unknown): string[] {
  if (json === null || typeof json !== "object" || Array.isArray(json)) return [];
  const profiles = (json as Record<string, unknown>).review_profiles;
  if (Array.isArray(profiles)) {
    return profiles
      .map((entry) => (entry && typeof entry === "object" ? (entry as Record<string, unknown>).name : entry))
      .filter((name): name is string => typeof name === "string" && name.length > 0);
  }
  if (profiles && typeof profiles === "object") return Object.keys(profiles);
  return [];
}

/** Review profiles in `.entire/settings.json` and `.entire/settings.local.json` of a checkout. */
export async function entireProfiles(checkout: string): Promise<{ found: boolean; profiles: string[] }> {
  let found = false;
  const profiles = new Set<string>();
  for (const name of ["settings.json", "settings.local.json"]) {
    let text: string;
    try {
      text = await readFile(path.join(checkout, ".entire", name), "utf8");
    } catch {
      continue;
    }
    found = true;
    try {
      for (const profile of profilesFromSettings(JSON.parse(text))) profiles.add(profile);
    } catch {
      // Not JSON: Entire will say so itself.
    }
  }
  return { found, profiles: [...profiles].sort() };
}

/** Labels by repository key, read once per ten minutes. */
export class RepoLabels {
  private readonly cache = new Map<string, { atMs: number; label: Promise<string> }>();

  constructor(
    private readonly read: (repoKey: string) => Promise<string> = repoLabel,
    private readonly now: () => number = Date.now,
  ) {}

  get(repoKey: string): Promise<string> {
    const cached = this.cache.get(repoKey);
    if (cached && this.now() - cached.atMs < 10 * 60_000) return cached.label;
    const label = this.read(repoKey).catch(() => path.basename(repoKey) || repoKey);
    this.cache.set(repoKey, { atMs: this.now(), label });
    return label;
  }
}

/** The settings form's look at a typed path: the repository, its label and its Entire profiles. */
export async function inspectRepo(
  directory: string,
  resolve: (directory: string) => Promise<RepoLocation>,
  labels: RepoLabels,
): Promise<{ ok: true; inspection: RepoInspection } | RpcFailure> {
  let repo: RepoLocation;
  try {
    repo = await resolve(directory);
  } catch (error) {
    if (error instanceof RepoResolveError) return rpcFailure(error.code, error.message);
    throw error;
  }
  const [label, entire] = await Promise.all([labels.get(repo.key), entireProfiles(repo.toplevel)]);
  return { ok: true, inspection: { repo, label, profiles: entire.profiles, entireSettingsFound: entire.found } };
}
