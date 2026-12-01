import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import path from "node:path";
import { gitEnvironment } from "../git";
import type { CommandRunner } from "./command";

/**
 * A fingerprint of a checkout, taken before and after a review to tell whether reviewers changed
 * it (Codex reviewers run with a workspace-write sandbox once a project is trusted): HEAD, and for
 * every path `git status` reports, its status, its staged blob and a fingerprint of what is on
 * disk. Entire's own files under `.entire/` (copied transcripts) are left out.
 */
export interface CheckoutState {
  head: string | null;
  /** Path → `<status> <index blob> <disk fingerprint>`; null when git status could not be read. */
  entries: Map<string, string> | null;
  /**
   * True when the snapshot could not cover every changed path (too many, or some unreadable), so
   * an equal comparison is not proof that nothing changed.
   */
  incomplete: boolean;
}

const IGNORED_PREFIX = ".entire/";
export const MAX_ENTRIES = 2_000;
/** Larger files are fingerprinted by size and modification time instead of their content. */
const MAX_HASHED_BYTES = 64 * 1024 * 1024;
/** Marks a path whose disk state could not be read. */
const UNREADABLE = "?";

/** Paths and statuses from `git status --porcelain=v1 -z`, skipping rename sources. */
export function porcelainEntries(output: string): { status: string; path: string }[] {
  const records = output.split("\0");
  const entries: { status: string; path: string }[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] as string;
    if (record.length < 4) continue;
    const status = record.slice(0, 2);
    entries.push({ status, path: record.slice(3) });
    // Renames and copies are followed by their source path.
    if (status.includes("R") || status.includes("C")) index += 1;
  }
  return entries;
}

/** Staged blob ids from `git diff --cached --no-renames --raw -z --abbrev=40`. */
export function stagedBlobs(output: string): Map<string, string> {
  const blobs = new Map<string, string>();
  const records = output.split("\0");
  for (let index = 0; index + 1 < records.length; index += 2) {
    const meta = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) \S+$/.exec(records[index] as string);
    if (meta) blobs.set(records[index + 1] as string, meta[1] as string);
  }
  return blobs;
}

async function hashFile(file: string): Promise<string> {
  const hash = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("end", () => resolve())
      .on("error", reject);
  });
  return hash.digest("hex");
}

/**
 * What is on disk at a path: a symlink by its target (not the file it points to), a file by its
 * content, a missing path as such. Failures affect only this path.
 */
export async function diskFingerprint(file: string): Promise<string> {
  try {
    const info = await lstat(file);
    if (info.isSymbolicLink()) return `link:${await readlink(file)}`;
    if (info.isDirectory()) return "directory";
    if (!info.isFile()) return `other:${info.mode}`;
    if (info.size > MAX_HASHED_BYTES) return `large:${info.size}:${info.mtimeMs}`;
    return `file:${await hashFile(file)}`;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : UNREADABLE;
  }
}

export async function snapshotCheckout(
  run: CommandRunner,
  cwd: string,
  options: { maxEntries?: number } = {},
): Promise<CheckoutState> {
  const maxEntries = options.maxEntries ?? MAX_ENTRIES;
  const gitOptions = { cwd, env: gitEnvironment(), timeoutMs: 30_000, maxOutputBytes: 8 * 1024 * 1024 };
  const [head, status, staged] = await Promise.all([
    run(["git", "rev-parse", "HEAD"], gitOptions),
    run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], gitOptions),
    run(["git", "diff", "--cached", "--no-renames", "--raw", "-z", "--abbrev=40"], gitOptions),
  ]);
  const headValue = head.exitCode === 0 ? head.stdout.trim() : null;
  if (status.exitCode !== 0 || status.truncated) return { head: headValue, entries: null, incomplete: true };

  const all = porcelainEntries(status.stdout).filter((entry) => !entry.path.startsWith(IGNORED_PREFIX));
  const listed = all.slice(0, maxEntries);
  const stagedOk = staged.exitCode === 0 && !staged.truncated;
  const blobs = stagedOk ? stagedBlobs(staged.stdout) : new Map<string, string>();
  let incomplete = all.length > listed.length || !stagedOk;

  const entries = new Map<string, string>();
  for (const entry of listed) {
    // Content fingerprints catch edits to files that were already modified before the review.
    const disk = await diskFingerprint(path.join(cwd, entry.path));
    if (disk === UNREADABLE) incomplete = true;
    entries.set(entry.path, `${entry.status} ${blobs.get(entry.path) ?? "-"} ${disk}`);
  }
  return { head: headValue, entries, incomplete };
}

export interface CheckoutChange {
  headBefore?: string;
  headAfter?: string;
  changedPaths: string[];
  /** Some paths could not be compared: the checkout may have changed in ways not listed. */
  incomplete?: boolean;
}

/**
 * How the checkout changed. Null only when both snapshots were complete and equal; otherwise the
 * definite changes, with `incomplete` when part of the checkout could not be compared.
 */
export function compareCheckouts(before: CheckoutState, after: CheckoutState): CheckoutChange | null {
  const headMoved = before.head !== null && after.head !== null && before.head !== after.head;
  const changedPaths: string[] = [];
  let incomplete = before.incomplete || after.incomplete || !before.entries || !after.entries;
  if (before.entries && after.entries) {
    for (const [file, value] of after.entries) {
      const previous = before.entries.get(file);
      if (previous === value && value.endsWith(` ${UNREADABLE}`)) {
        // Unreadable both times: whether it changed is unknown.
        incomplete = true;
      } else if (previous !== value) {
        changedPaths.push(file);
      }
    }
    for (const file of before.entries.keys()) {
      if (!after.entries.has(file)) changedPaths.push(file);
    }
  }
  if (!headMoved && changedPaths.length === 0 && !incomplete) return null;
  return {
    ...(headMoved ? { headBefore: before.head as string, headAfter: after.head as string } : {}),
    changedPaths: changedPaths.sort(),
    ...(incomplete ? { incomplete } : {}),
  };
}
