import path from "node:path";
import { normalizeAgentName } from "./entire";
import type { ActivityFs } from "./fs";

/** A reviewer as the matcher sees it. */
export interface MatchReviewer {
  key: string;
  agent: string;
  startedAtMs: number;
  model?: string;
}

/** A session that may belong to a reviewer. */
export interface MatchCandidate {
  id: string;
  agent?: string;
  startedAtMs?: number;
  model?: string;
}

/** How far a candidate's start may lie before and after the reviewer process's start. */
export interface MatchWindow {
  beforeMs: number;
  afterMs: number;
}

/** Entire registers a session when its first hook runs, up to a few seconds after the spawn. */
export const ENTIRE_START_WINDOW: MatchWindow = { beforeMs: 2_000, afterMs: 15_000 };
/** Session files appear about a second after the spawn; process start times are often whole seconds. */
export const SESSION_FILE_START_WINDOW: MatchWindow = { beforeMs: 1_500, afterMs: 3_000 };

export function agentsCompatible(reviewer: string, candidate: string | undefined): boolean {
  if (!candidate) return true;
  return normalizeAgentName(reviewer) === normalizeAgentName(candidate);
}

function modelKey(model: string): string {
  return model
    .toLowerCase()
    // Claude Code's context window suffix, such as `sonnet[1m]`, names no other model.
    .replace(/\[[^\]]*\]$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/** A release after the model's name: a date, or `latest` for whichever release is current. */
const RELEASE_SUFFIX = /-(\d{8}|\d{4}-\d{2}-\d{2}|latest)$/;

/** Claude Code's family aliases: each runs a model of that family. */
const MODEL_FAMILIES = new Set(["opus", "sonnet", "haiku"]);

interface ModelName {
  /** The name without its release, such as `claude-opus-4-1`. */
  base: string;
  /** A release date, `latest`, or undefined for the current release. */
  release?: string;
  /**
   * A name without a version (`opus`, `opusplan`, `default`): an alias for whatever model it
   * currently runs, not one model.
   */
  alias: boolean;
  /** The Claude family the name runs, when it says. */
  family?: string;
}

function parseModel(model: string): ModelName {
  const key = modelKey(model);
  const match = RELEASE_SUFFIX.exec(key);
  const base = match ? key.slice(0, match.index) : key;
  const alias = !/\d/.test(base);
  const family = alias
    ? MODEL_FAMILIES.has(base)
      ? base
      : undefined
    : base.split("-").find((token) => MODEL_FAMILIES.has(token));
  return { base, release: match?.[1], alias, family };
}

function isDate(release: string | undefined): boolean {
  return release !== undefined && release !== "latest";
}

/**
 * 1: same model, 0: unknown, -1: different.
 *
 * Two versioned names are the same model when their names without the release are equal, unless
 * both name a release date and the dates differ: `claude-opus-4-1`, `claude-opus-4-1-20250805`
 * and `claude-opus-4-1-latest` match, but `gpt-5.1-codex` and `gpt-5.1-codex-mini` do not.
 *
 * An alias is compared only by the family it runs: `opus` matches an Opus model and not a
 * Sonnet one. Any other alias (`opusplan` runs Opus or Sonnet, `default` depends on the account)
 * cannot be compared and is unknown, so it never rules a pair out.
 */
export function compareModels(reviewer: string | undefined, candidate: string | undefined): -1 | 0 | 1 {
  if (!reviewer || !candidate) return 0;
  const a = parseModel(reviewer);
  const b = parseModel(candidate);
  if (!a.base || !b.base) return 0;
  if (a.base === b.base && a.release === b.release) return 1;
  if (!a.alias && !b.alias) {
    if (a.base !== b.base) return -1;
    return isDate(a.release) && isDate(b.release) ? -1 : 1;
  }
  // An alias against another name: only a family on both sides can tell.
  if (!a.family || !b.family) return 0;
  return a.family === b.family ? 1 : -1;
}

/** Whether a candidate can be the reviewer's at all: same agent, started within `window`, no other model. */
export function pairable(reviewer: MatchReviewer, candidate: MatchCandidate, window: MatchWindow): boolean {
  if (candidate.startedAtMs === undefined || !agentsCompatible(reviewer.agent, candidate.agent)) return false;
  const delta = candidate.startedAtMs - reviewer.startedAtMs;
  if (!(delta >= -window.beforeMs && delta <= window.afterMs)) return false;
  return compareModels(reviewer.model, candidate.model) >= 0;
}

/** Start times closer than this cannot tell two candidates (or two reviewers) apart. */
export const AMBIGUITY_MARGIN_MS = 500;

interface Pair {
  reviewer: string;
  candidate: string;
  model: number;
  distance: number;
}

/** Closest start first. Models only rule pairs out (see `clearlyBetter`), so they do not rank. */
function rank(a: Pair, b: Pair): number {
  return a.distance - b.distance;
}

/**
 * Whether `best` wins over `next` by a clear start-time difference. Models only rule pairs out:
 * a matching model does not beat an unknown one, which may still turn out to be the same.
 */
function clearlyBetter(best: Pair, next: Pair | undefined): boolean {
  return !next || next.distance - best.distance >= AMBIGUITY_MARGIN_MS;
}

/**
 * Pairs reviewers with candidates of the same agent that started within `window` of them. A
 * different model rules a pair out, and `compatible` can rule out more. A pair is made only when
 * the candidate is clearly the reviewer's best and the reviewer clearly the candidate's best by
 * start time; ambiguous ones stay unpaired until later evidence separates them.
 * Returns reviewer key → candidate id.
 */
export function assignByStartTime<R extends MatchReviewer, C extends MatchCandidate>(
  reviewers: readonly R[],
  candidates: readonly C[],
  window: MatchWindow,
  compatible: (reviewer: R, candidate: C) => boolean = () => true,
): Map<string, string> {
  const pairs: Pair[] = [];
  for (const reviewer of reviewers) {
    for (const candidate of candidates) {
      if (!pairable(reviewer, candidate, window) || !compatible(reviewer, candidate)) continue;
      pairs.push({
        reviewer: reviewer.key,
        candidate: candidate.id,
        model: compareModels(reviewer.model, candidate.model),
        distance: Math.abs(candidate.startedAtMs! - reviewer.startedAtMs),
      });
    }
  }

  const assigned = new Map<string, string>();
  const used = new Set<string>();
  const open = (pair: Pair) => !assigned.has(pair.reviewer) && !used.has(pair.candidate);
  for (let progress = true; progress; ) {
    progress = false;
    for (const reviewer of reviewers) {
      if (assigned.has(reviewer.key)) continue;
      const mine = pairs.filter((pair) => pair.reviewer === reviewer.key && open(pair)).sort(rank);
      const best = mine[0];
      if (!best || !clearlyBetter(best, mine[1])) continue;
      const rivals = pairs.filter((pair) => pair.candidate === best.candidate && open(pair)).sort(rank);
      if (rivals[0]?.reviewer !== reviewer.key || !clearlyBetter(rivals[0], rivals[1])) continue;
      assigned.set(reviewer.key, best.candidate);
      used.add(best.candidate);
      progress = true;
    }
  }
  return assigned;
}

/** Whether a path recorded by another program is the checkout, allowing for symlinks. */
export class CheckoutMatcher {
  private readonly targets = new Set<string>();
  private readonly resolved = new Map<string, Promise<string | undefined>>();
  private ready: Promise<void> | undefined;

  constructor(
    private readonly fs: ActivityFs,
    private readonly checkout: string,
  ) {
    this.targets.add(path.resolve(checkout));
  }

  /** The checkout's path as given and as resolved. */
  async paths(): Promise<string[]> {
    await this.init();
    return [...this.targets];
  }

  async matches(candidate: string | undefined): Promise<boolean> {
    if (!candidate || !path.isAbsolute(candidate)) return false;
    await this.init();
    const normalized = path.resolve(candidate);
    if (this.targets.has(normalized)) return true;
    let real = this.resolved.get(normalized);
    if (!real) {
      real = this.fs.realpath(normalized);
      this.resolved.set(normalized, real);
    }
    const resolved = await real;
    // Only a resolution is kept: a path that could not be resolved is tried again next time.
    if (resolved === undefined) this.resolved.delete(normalized);
    return resolved !== undefined && this.targets.has(path.resolve(resolved));
  }

  private init(): Promise<void> {
    this.ready ??= this.fs.realpath(this.checkout).then((real) => {
      if (real) this.targets.add(path.resolve(real));
      // The checkout could not be resolved: try again on the next call.
      else this.ready = undefined;
    });
    return this.ready;
  }
}
