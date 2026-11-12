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
  return model.toLowerCase().replace(/[^a-z0-9]+/g, "-");
}

/** 1: same model, 0: unknown, -1: different. An alias such as `opus` matches the full name. */
export function compareModels(reviewer: string | undefined, candidate: string | undefined): -1 | 0 | 1 {
  if (!reviewer || !candidate) return 0;
  const a = modelKey(reviewer);
  const b = modelKey(candidate);
  return a === b || a.includes(b) || b.includes(a) ? 1 : -1;
}

/**
 * Pairs reviewers with candidates of the same agent that started within `window` of them. A
 * different model rules a pair out; a matching model wins over a closer start time. Each reviewer
 * and candidate is used at most once. Returns reviewer key → candidate id.
 */
export function assignByStartTime(
  reviewers: readonly MatchReviewer[],
  candidates: readonly MatchCandidate[],
  window: MatchWindow,
): Map<string, string> {
  const pairs: { reviewer: string; candidate: string; model: number; distance: number }[] = [];
  for (const reviewer of reviewers) {
    for (const candidate of candidates) {
      if (candidate.startedAtMs === undefined) continue;
      if (!agentsCompatible(reviewer.agent, candidate.agent)) continue;
      const delta = candidate.startedAtMs - reviewer.startedAtMs;
      if (delta < -window.beforeMs || delta > window.afterMs) continue;
      const model = compareModels(reviewer.model, candidate.model);
      if (model < 0) continue;
      pairs.push({ reviewer: reviewer.key, candidate: candidate.id, model, distance: Math.abs(delta) });
    }
  }
  pairs.sort(
    (a, b) =>
      b.model - a.model ||
      a.distance - b.distance ||
      a.reviewer.localeCompare(b.reviewer) ||
      a.candidate.localeCompare(b.candidate),
  );
  const assigned = new Map<string, string>();
  const used = new Set<string>();
  for (const pair of pairs) {
    if (assigned.has(pair.reviewer) || used.has(pair.candidate)) continue;
    assigned.set(pair.reviewer, pair.candidate);
    used.add(pair.candidate);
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
    return resolved !== undefined && this.targets.has(path.resolve(resolved));
  }

  private init(): Promise<void> {
    this.ready ??= this.fs.realpath(this.checkout).then((real) => {
      if (real) this.targets.add(path.resolve(real));
    });
    return this.ready;
  }
}
