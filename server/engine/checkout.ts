import { gitEnvironment } from "../git";
import type { CommandRunner } from "./command";

/**
 * A fingerprint of a checkout, taken before and after a review to tell whether reviewers changed
 * it (Codex reviewers run with a workspace-write sandbox once a project is trusted): HEAD, and for
 * every path `git status` reports, its status and content hash. Entire's own files under
 * `.entire/` (copied transcripts) are left out.
 */
export interface CheckoutState {
  head: string | null;
  /** Path → `<status> <blob hash>`; null when git status could not be read. */
  entries: Map<string, string> | null;
}

const IGNORED_PREFIX = ".entire/";
const MAX_ENTRIES = 2_000;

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

export async function snapshotCheckout(run: CommandRunner, cwd: string): Promise<CheckoutState> {
  const options = { cwd, env: gitEnvironment(), timeoutMs: 30_000, maxOutputBytes: 8 * 1024 * 1024 };
  const [head, status] = await Promise.all([
    run(["git", "rev-parse", "HEAD"], options),
    run(["git", "status", "--porcelain=v1", "-z", "--untracked-files=all"], options),
  ]);
  const headValue = head.exitCode === 0 ? head.stdout.trim() : null;
  if (status.exitCode !== 0 || status.truncated) return { head: headValue, entries: null };

  const listed = porcelainEntries(status.stdout)
    .filter((entry) => !entry.path.startsWith(IGNORED_PREFIX))
    .slice(0, MAX_ENTRIES);
  // Content hashes catch edits to files that were already modified before the review.
  const present = listed.filter((entry) => !entry.status.includes("D"));
  const hashes = new Map<string, string>();
  if (present.length > 0) {
    const hashed = await run(["git", "hash-object", "--no-filters", "--", ...present.map((entry) => entry.path)], options);
    if (hashed.exitCode === 0) {
      const lines = hashed.stdout.trim().split("\n");
      present.forEach((entry, index) => hashes.set(entry.path, lines[index] ?? ""));
    }
  }
  const entries = new Map<string, string>();
  for (const entry of listed) entries.set(entry.path, `${entry.status} ${hashes.get(entry.path) ?? ""}`);
  return { head: headValue, entries };
}

export interface CheckoutChange {
  headBefore?: string;
  headAfter?: string;
  changedPaths: string[];
}

/** How the checkout changed, or null when it did not (or it could not be read). */
export function compareCheckouts(before: CheckoutState, after: CheckoutState): CheckoutChange | null {
  const headMoved = before.head !== null && after.head !== null && before.head !== after.head;
  const changedPaths: string[] = [];
  if (before.entries && after.entries) {
    for (const [path, value] of after.entries) {
      if (before.entries.get(path) !== value) changedPaths.push(path);
    }
    for (const path of before.entries.keys()) {
      if (!after.entries.has(path)) changedPaths.push(path);
    }
  }
  if (!headMoved && changedPaths.length === 0) return null;
  return {
    ...(headMoved ? { headBefore: before.head as string, headAfter: after.head as string } : {}),
    changedPaths: changedPaths.sort(),
  };
}
