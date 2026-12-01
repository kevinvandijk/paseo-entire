import { z } from "zod";

/** Parsers for the Entire CLI's informational commands (Entire CLI 0.13). */

/** `Entire CLI 0.13.2` (first line of `entire version`). */
export function parseEntireVersion(output: string): string | undefined {
  const match = /Entire CLI\s+v?(\d+\.\d+\.\d+[^\s]*)/i.exec(output);
  return match?.[1];
}

const statusSchema = z.looseObject({
  enabled: z.boolean().optional(),
  agents: z.array(z.string()).optional(),
  hooks_outdated: z.array(z.string()).optional(),
  codex_hooks: z.looseObject({ state: z.string().optional() }).optional(),
  active_sessions: z
    .array(
      z.looseObject({
        agent: z.string().optional(),
        session_id: z.string().optional(),
        worktree_path: z.string().optional(),
        status: z.string().optional(),
      }),
    )
    .optional(),
});
export type EntireStatus = z.infer<typeof statusSchema>;

/** `entire status --json`, or undefined when the output is not that JSON. */
export function parseEntireStatusJson(output: string): EntireStatus | undefined {
  try {
    const parsed = statusSchema.safeParse(JSON.parse(output));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const HEALTHY_CODEX_HOOK_STATES = new Set(["ok", "up_to_date", "current", "installed", "not_applicable"]);

/** Warnings from `entire status --json`. */
export function statusWarnings(status: EntireStatus): string[] {
  const warnings: string[] = [];
  if (status.enabled === false) warnings.push("Entire is not enabled in this repository.");
  for (const agent of status.hooks_outdated ?? []) {
    warnings.push(`Entire's ${agent} hooks are out of date.`);
  }
  const codexState = status.codex_hooks?.state;
  if (codexState && !HEALTHY_CODEX_HOOK_STATES.has(codexState)) {
    warnings.push(`Entire's Codex hooks: ${codexState.replace(/_/g, " ")}.`);
  }
  return warnings;
}

/** Warnings from plain `entire status` output: lines marked with `!`. */
export function plainStatusWarnings(output: string): string[] {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("!") || line.startsWith("⚠"))
    .map((line) => line.replace(/^[!⚠]\s*/, ""));
}

export interface ReviewProfile {
  name: string;
  /** Reviewer agents, such as `claude-code` and `codex`, when listed. */
  reviewerAgents: string[];
}

/**
 * `entire review --list`:
 *
 *   Profiles:
 *     <name>
 *       reviewers: claude-code · <model>, codex · <model>
 *       judge:      Claude Code · <model>
 */
export function parseProfileList(output: string): ReviewProfile[] {
  const profiles: ReviewProfile[] = [];
  let inProfiles = false;
  let current: ReviewProfile | undefined;
  for (const line of output.split("\n")) {
    if (/^Profiles:\s*$/.test(line)) {
      inProfiles = true;
      continue;
    }
    if (!inProfiles) continue;
    if (line.trim() === "") continue;
    const indent = /^(\s*)/.exec(line)?.[1]?.length ?? 0;
    if (indent === 0) {
      inProfiles = false;
      current = undefined;
      continue;
    }
    const detail = /^\s+([a-z_ ]+):\s*(.*)$/i.exec(line);
    if (current && detail && indent > 2) {
      if ((detail[1] as string).trim() === "reviewers") {
        current.reviewerAgents = (detail[2] as string)
          .split(",")
          .map((entry) => (entry.split("·")[0] ?? "").trim())
          .filter((entry) => entry !== "");
      }
      continue;
    }
    // Entire marks the default profile with a `(default)` suffix.
    const name = /^\s+(\S+)(?:\s+\(default\))?\s*$/.exec(line);
    if (name) {
      current = { name: name[1] as string, reviewerAgents: [] };
      profiles.push(current);
    }
  }
  return profiles;
}
