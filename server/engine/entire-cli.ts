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
  codex_hooks: z
    .looseObject({
      state: z.string().optional(),
      /** This checkout's `.codex/hooks.json`. */
      worktree_path: z.string().optional(),
      /** The hooks file Codex runs here: the main checkout's in a linked worktree. */
      discovered_path: z.string().optional(),
      project_layer_path: z.string().optional(),
      error: z.string().optional(),
      missing_hooks: z.array(z.string()).optional(),
      missing_approvals: z.array(z.string()).optional(),
    })
    .optional()
    .catch(undefined),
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

/**
 * Warnings from `entire status --json`, apart from `codex_hooks`: the pre-run checks turn that into
 * their own notice (see `codex-hooks.ts`).
 */
export function statusWarnings(status: EntireStatus): string[] {
  const warnings: string[] = [];
  if (status.enabled === false) warnings.push("Entire is not enabled in this repository.");
  for (const agent of status.hooks_outdated ?? []) {
    warnings.push(`Entire's ${agent} hooks are out of date.`);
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

/**
 * Whether a plain `entire status` warning is Entire's line for `codex_hooks`, such as "Codex hook
 * discovery unresolved · run 'entire doctor'". Entire's line for outdated hooks in this checkout
 * ("Codex hooks out of date") comes from `hooks_outdated` instead.
 */
export function isCodexHooksLine(line: string): boolean {
  return /\bCodex\b/.test(line) && !/^Codex hooks out of date\b/.test(line);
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
