import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

/**
 * Files Entire writes in the git common directory (Entire CLI 0.13):
 *
 * - `entire-review/manifests/<YYYYMMDDTHHMMSS>-<session-id>.json` (`version: 1`), written when a
 *   review ends. The timestamp is UTC and equals the printed findings handle. `sources` lists only
 *   reviewers Entire tracked through hooks.
 * - `entire-sessions/<session-id>.json`: session state, `kind: "agent_review"` for reviewers, with
 *   `worktree_path`, `phase`, `owner.pid` and `transcript_path`.
 *
 * Both are read loosely; unknown or malformed files are skipped.
 */

const manifestSourceSchema = z.looseObject({
  session_id: z.string().optional(),
  agent: z.string().optional(),
  label: z.string().optional(),
  status: z.string().optional(),
  output: z.string().optional(),
});

export const manifestSchema = z.looseObject({
  version: z.number(),
  worktree_path: z.string().optional(),
  created_at: z.string().optional(),
  starting_sha: z.string().optional(),
  sources: z.array(manifestSourceSchema).catch([]).default([]),
  aggregate_output: z.string().optional(),
});
export type ReviewManifest = z.infer<typeof manifestSchema>;
export type ManifestSource = z.infer<typeof manifestSourceSchema>;

export interface ManifestFile {
  file: string;
  /** The run stamp from the file name, which is also the findings handle. */
  stamp: string;
  /** Epoch milliseconds of the stamp. */
  stampMs: number;
  manifest: ReviewManifest;
}

const MANIFEST_NAME = /^(\d{8}T\d{6})-.+\.json$/;

/** `20260102T030405` (UTC) to epoch milliseconds. */
export function stampToMs(stamp: string): number | null {
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})$/.exec(stamp);
  if (!match) return null;
  const [, year, month, day, hour, minute, second] = match.map(Number) as number[];
  return Date.UTC(year as number, (month as number) - 1, day, hour, minute, second);
}

export interface FileReader {
  readFile(file: string): Promise<string>;
  readdir(directory: string): Promise<string[]>;
  stat(file: string): Promise<{ mtimeMs: number; size: number }>;
}

export const nodeFileReader: FileReader = {
  readFile: (file) => readFile(file, "utf8"),
  readdir: (directory) => readdir(directory),
  stat: async (file) => {
    const info = await stat(file);
    return { mtimeMs: info.mtimeMs, size: info.size };
  },
};

export function manifestDirectory(commonDir: string): string {
  return path.join(commonDir, "entire-review", "manifests");
}

/** Manifests newer than `sinceMs` (by their stamp), newest first. */
export async function readManifests(
  commonDir: string,
  options: { sinceMs?: number; files?: FileReader } = {},
): Promise<ManifestFile[]> {
  const files = options.files ?? nodeFileReader;
  const directory = manifestDirectory(commonDir);
  let names: string[];
  try {
    names = await files.readdir(directory);
  } catch {
    return [];
  }
  const found: ManifestFile[] = [];
  for (const name of names) {
    const match = MANIFEST_NAME.exec(name);
    if (!match) continue;
    const stamp = match[1] as string;
    const stampMs = stampToMs(stamp);
    if (stampMs === null || (options.sinceMs !== undefined && stampMs < options.sinceMs)) continue;
    try {
      const parsed = manifestSchema.safeParse(JSON.parse(await files.readFile(path.join(directory, name))));
      if (parsed.success && parsed.data.version === 1) {
        found.push({ file: path.join(directory, name), stamp, stampMs, manifest: parsed.data });
      }
    } catch {
      // Unreadable or partly written; skip.
    }
  }
  return found.sort((a, b) => b.stampMs - a.stampMs);
}

/**
 * What ties a manifest to one run. A manifest can only belong to a run in which an `entire
 * review` process was observed: without one there is no correlation at all.
 */
export interface RunCorrelation {
  worktreePath: string;
  /** Start of the `entire review` process observed in this run (epoch ms). */
  entireStartedAtMs: number;
  /** When the run ended. */
  endedAtMs: number;
  /** The handle Entire printed for this run. When set, no other manifest is accepted. */
  findingsHandle?: string;
  /** Session ids Entire's session state shows for this run's reviewer processes. */
  sessionIds?: ReadonlySet<string>;
}

function belongsToRun(entry: ManifestFile, run: RunCorrelation): boolean {
  const { manifest } = entry;
  if (manifest.worktree_path === undefined) return false;
  if (path.resolve(manifest.worktree_path) !== path.resolve(run.worktreePath)) return false;
  // Created by this Entire process: a valid creation time within its lifetime.
  const createdMs = manifest.created_at ? Date.parse(manifest.created_at) : Number.NaN;
  if (Number.isNaN(createdMs)) return false;
  if (createdMs < run.entireStartedAtMs || createdMs > run.endedAtMs) return false;
  if (entry.stampMs < Math.floor(run.entireStartedAtMs / 1000) * 1000 || entry.stampMs > run.endedAtMs) return false;
  // When this run's reviewer sessions are known, the manifest must list one of them.
  if (run.sessionIds && run.sessionIds.size > 0) {
    const listed = manifest.sources.flatMap((source) => (source.session_id ? [source.session_id] : []));
    if (!listed.some((id) => run.sessionIds?.has(id))) return false;
  }
  return true;
}

/**
 * The manifest of one run: with a printed findings handle only the manifest stamped with it,
 * otherwise the earliest eligible one. Eligible means: this checkout, created (valid time) while
 * this run's `entire review` process ran, and listing one of this run's reviewer sessions when
 * they are known. Anything else never supplies a result.
 */
export function findRunManifest(
  manifests: readonly ManifestFile[],
  run: RunCorrelation,
): ManifestFile | undefined {
  const matching = manifests.filter((entry) => belongsToRun(entry, run));
  if (run.findingsHandle) return matching.find((entry) => entry.stamp === run.findingsHandle);
  return matching.sort((a, b) => a.stampMs - b.stampMs)[0];
}

/** `codex:gpt-6-1-sol  (codex, model gpt-6.1-sol)` → slot, agent and model. */
export function parseSourceLabel(label: string): { slot: string; agent?: string; model?: string } {
  const match = /^(\S+)\s+\((\S+?)(?:,\s*model\s+(.+?))?\)\s*$/.exec(label.trim());
  if (!match) return { slot: label.trim() };
  return { slot: match[1] as string, agent: match[2], model: match[3] };
}

const sessionStateSchema = z.looseObject({
  session_id: z.string().optional(),
  kind: z.string().optional(),
  phase: z.string().optional(),
  worktree_path: z.string().optional(),
  agent_type: z.string().optional(),
  model_name: z.string().optional(),
  started_at: z.string().optional(),
  ended_at: z.string().optional(),
  transcript_path: z.string().optional(),
  owner: z.looseObject({ pid: z.number().optional(), start: z.union([z.string(), z.number()]).optional() }).optional(),
});

export interface EntireSessionState {
  sessionId: string;
  kind?: string;
  phase?: string;
  worktreePath?: string;
  agentType?: string;
  model?: string;
  startedAt?: string;
  endedAt?: string;
  transcriptPath?: string;
  ownerPid?: number;
  /** The owner process's start time (epoch ms), to tell it from a later process with its pid. */
  ownerStartedAtMs?: number;
}

const SESSION_FILE = /^[0-9A-Za-z][0-9A-Za-z_-]*\.json$/;

/** `owner.start` is epoch seconds with a fraction (`"1767322446.1"`). */
function ownerStart(value: string | number | undefined): number | undefined {
  const seconds = typeof value === "number" ? value : value === undefined ? Number.NaN : Number(value);
  return Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : undefined;
}

/** Whether a process start time (whole seconds from `ps`) matches a session's recorded owner start. */
export function sameOwnerProcess(sessionOwnerStartMs: number | undefined, processStartedAtMs: number): boolean {
  if (sessionOwnerStartMs === undefined) return false;
  return Math.abs(sessionOwnerStartMs - processStartedAtMs) < 1_500;
}

function sessionFromJson(text: string, name: string): EntireSessionState | undefined {
  try {
    const parsed = sessionStateSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return undefined;
    const state = parsed.data;
    return {
      sessionId: state.session_id ?? name.slice(0, -".json".length),
      kind: state.kind,
      phase: state.phase,
      worktreePath: state.worktree_path,
      agentType: state.agent_type,
      model: state.model_name,
      startedAt: state.started_at,
      endedAt: state.ended_at,
      transcriptPath: state.transcript_path,
      ownerPid: state.owner?.pid,
      ownerStartedAtMs: ownerStart(state.owner?.start),
    };
  } catch {
    // Partly written.
    return undefined;
  }
}

/**
 * Entire's session state files, read through a cache keyed by size and modification time, so a
 * pass rereads only files that changed, and at most `maxReadsPerPass` of them.
 */
export class SessionStateCache {
  private readonly entries = new Map<string, { mtimeMs: number; size: number; state?: EntireSessionState }>();

  constructor(
    private readonly files: FileReader = nodeFileReader,
    private readonly maxReadsPerPass = 50,
  ) {}

  /** For tests: how many files were read in total. */
  reads = 0;

  async read(commonDir: string): Promise<EntireSessionState[]> {
    const directory = path.join(commonDir, "entire-sessions");
    let names: string[];
    try {
      names = await this.files.readdir(directory);
    } catch {
      return [];
    }
    const states: EntireSessionState[] = [];
    const present = new Set<string>();
    let readsLeft = this.maxReadsPerPass;
    for (const name of names) {
      if (!SESSION_FILE.test(name)) continue;
      const file = path.join(directory, name);
      present.add(file);
      let info: { mtimeMs: number; size: number };
      try {
        info = await this.files.stat(file);
      } catch {
        continue;
      }
      const cached = this.entries.get(file);
      if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
        if (cached.state) states.push(cached.state);
        continue;
      }
      if (readsLeft <= 0) {
        // Over this pass's budget: use what was read before, read it on a later pass.
        if (cached?.state) states.push(cached.state);
        continue;
      }
      readsLeft -= 1;
      this.reads += 1;
      let state: EntireSessionState | undefined;
      try {
        state = sessionFromJson(await this.files.readFile(file), name);
      } catch {
        state = undefined;
      }
      this.entries.set(file, { ...info, state });
      if (state) states.push(state);
    }
    for (const file of this.entries.keys()) {
      if (file.startsWith(directory + path.sep) && !present.has(file)) this.entries.delete(file);
    }
    return states;
  }
}

/** Reads every session state once, without a cache. */
export async function readSessionStates(
  commonDir: string,
  files: FileReader = nodeFileReader,
): Promise<EntireSessionState[]> {
  return new SessionStateCache(files, Number.POSITIVE_INFINITY).read(commonDir);
}

/** A reviewer session Entire still considers live, for the given checkout. */
export function isLiveReviewSession(state: EntireSessionState, worktreePath: string): boolean {
  return (
    state.kind === "agent_review" &&
    state.phase !== "ended" &&
    state.endedAt === undefined &&
    state.worktreePath !== undefined &&
    path.resolve(state.worktreePath) === path.resolve(worktreePath)
  );
}

/** Entire's agent display names (`Claude Code`, `Codex`) to its agent ids. */
export function agentIdFromType(agentType: string | undefined): string | undefined {
  if (!agentType) return undefined;
  const normalized = agentType.trim().toLowerCase();
  if (normalized === "claude code") return "claude-code";
  return normalized.replace(/\s+/g, "-");
}
