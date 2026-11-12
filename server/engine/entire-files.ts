import { readFile, readdir } from "node:fs/promises";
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
}

export const nodeFileReader: FileReader = {
  readFile: (file) => readFile(file, "utf8"),
  readdir: (directory) => readdir(directory),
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
 * The manifest of one run: the one whose stamp is the printed findings handle, else the earliest
 * for this checkout stamped after the run started (stamps have one-second precision).
 */
export function findRunManifest(
  manifests: readonly ManifestFile[],
  options: { worktreePath: string; startedAtMs: number; findingsHandle?: string },
): ManifestFile | undefined {
  const sameCheckout = manifests.filter(
    (entry) =>
      entry.manifest.worktree_path === undefined ||
      path.resolve(entry.manifest.worktree_path) === path.resolve(options.worktreePath),
  );
  if (options.findingsHandle) {
    const exact = sameCheckout.find((entry) => entry.stamp === options.findingsHandle);
    if (exact) return exact;
  }
  return sameCheckout
    .filter((entry) => entry.stampMs >= options.startedAtMs - 2_000)
    .sort((a, b) => a.stampMs - b.stampMs)[0];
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
  owner: z.looseObject({ pid: z.number().optional() }).optional(),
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
}

const SESSION_FILE = /^[0-9A-Za-z][0-9A-Za-z_-]*\.json$/;

export async function readSessionStates(
  commonDir: string,
  files: FileReader = nodeFileReader,
): Promise<EntireSessionState[]> {
  const directory = path.join(commonDir, "entire-sessions");
  let names: string[];
  try {
    names = await files.readdir(directory);
  } catch {
    return [];
  }
  const states: EntireSessionState[] = [];
  for (const name of names) {
    if (!SESSION_FILE.test(name)) continue;
    try {
      const parsed = sessionStateSchema.safeParse(
        JSON.parse(await files.readFile(path.join(directory, name))),
      );
      if (!parsed.success) continue;
      const state = parsed.data;
      states.push({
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
      });
    } catch {
      // Partly written; skip.
    }
  }
  return states;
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
