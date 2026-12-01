import { z } from "zod";
import { runStateSchema } from "./run-state";

/**
 * What the workspace panel polls: the repository's setup and the workspace's runs. Checks and
 * the gate status come from their own RPCs (both cached on the daemon); reviewer outputs come
 * per run on demand. An unchanged reply carries only the version.
 */

export const panelRepoSchema = z.object({
  /** `not-git`: the workspace is not a git checkout. `unconfigured`: no settings entry. */
  status: z.enum(["configured", "unconfigured", "not-git"]),
  /** The settings key (main checkout path). */
  key: z.string().optional(),
  /**
   * Changes whenever the repository's settings change (any field, extra PATH included), so
   * results that depend on them (checks, gate status) are fetched again.
   */
  signature: z.string().optional(),
  /** `owner/name` from the git remote, else the folder name. */
  label: z.string(),
  /** The workspace's checkout. */
  checkout: z.string().optional(),
  mode: z.enum(["profile", "command"]).optional(),
  profile: z.string().optional(),
  /** The review command as it runs, for display. */
  command: z.string().optional(),
  hasStatusCommand: z.boolean(),
  /** The status command as it runs, for display. */
  statusCommand: z.string().optional(),
  /** The "round running" marker file, relative to the git directory. */
  markerFile: z.string().optional(),
  /** Profile mode only: custom commands take no extra prompt. */
  takesExtraPrompt: z.boolean(),
});
export type PanelRepo = z.infer<typeof panelRepoSchema>;

export const sentFindingsSchema = z.object({
  agentId: z.string(),
  agentTitle: z.string().optional(),
  at: z.iso.datetime({ offset: true }),
});
export type SentFindings = z.infer<typeof sentFindingsSchema>;

/** A run as the panel polls it: without its output tail, which comes with the run's detail. */
export const panelRunSchema = runStateSchema.omit({ outputTail: true });
export type PanelRun = z.output<typeof panelRunSchema>;

export const panelStateSchema = z.object({
  repo: panelRepoSchema,
  /** Newest first, the active run included. */
  runs: z.array(panelRunSchema),
  /** Findings sent to agents, by run id. */
  sent: z.record(z.string(), z.array(sentFindingsSchema)),
});
export type PanelState = z.output<typeof panelStateSchema>;
