import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { panelStateSchema } from "./panel";
import { sendConsentSchema } from "./send-consent";
import { checkResultSchema, gateStateSchema, runStateSchema } from "./run-state";
import { isAbsolutePath } from "./settings";

/**
 * RPC contracts between the app and the daemon side. Every output is a result union: either
 * `{ ok: true, ... }` or `{ ok: false, error: { code, message } }`, so expected failures (an
 * unknown workspace, a repository that is not configured) reach the UI as data instead of as
 * thrown errors.
 */

export const rpcErrorCodeSchema = z.enum([
  "not_implemented",
  "invalid_input",
  "invalid_settings",
  "not_supported",
  "workspace_not_found",
  "not_a_git_repo",
  "git_unavailable",
  "repo_not_configured",
  "run_not_found",
  "run_active",
  "agent_not_found",
  /** The agent is working; sending would interrupt its turn. */
  "agent_busy",
  /** The agent's provider cannot steer: the person must confirm that sending may interrupt it. */
  "confirmation_required",
  "internal",
]);
export type RpcErrorCode = z.infer<typeof rpcErrorCodeSchema>;

export const rpcErrorSchema = z.object({
  code: rpcErrorCodeSchema,
  message: z.string(),
});
export type RpcError = z.infer<typeof rpcErrorSchema>;

export const rpcFailureSchema = z.object({
  ok: z.literal(false),
  error: rpcErrorSchema,
});
export type RpcFailure = z.infer<typeof rpcFailureSchema>;

export function rpcFailure(code: RpcErrorCode, message: string): RpcFailure {
  return { ok: false, error: { code, message } };
}

function resultSchema<Shape extends z.ZodRawShape>(shape: Shape) {
  return z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), ...shape }),
    rpcFailureSchema,
  ]);
}

const workspaceIdSchema = z.string().min(1);
const runIdSchema = z.string().min(1);
const agentIdSchema = z.string().min(1);

export const repoLocationSchema = z.object({
  /**
   * The settings key, shared by the main checkout and all its worktrees: the main checkout path.
   * When git does not record a main checkout (worktrees of a bare repository, or a repository
   * made with `--separate-git-dir`), it is the shared git directory instead.
   */
  key: z.string().min(1),
  /** The checkout the request resolved from. */
  toplevel: z.string().min(1),
  gitDir: z.string().min(1),
  commonDir: z.string().min(1),
  /** True for a linked worktree, false for the main checkout. */
  isWorktree: z.boolean(),
});
export type RepoLocation = z.infer<typeof repoLocationSchema>;

/**
 * Resolve a workspace, or a path typed in the settings screen, to its repository key. The path
 * must be a checkout, a worktree or a directory inside one; a bare repository itself is rejected
 * with `not_a_git_repo` because it has no checkout to review.
 */
export const resolveRepoRpc = defineRpc({
  name: "repo.resolve",
  input: z.union([
    z.object({ workspaceId: workspaceIdSchema }),
    z.object({ path: z.string().min(1).refine(isAbsolutePath, "Enter an absolute path.") }),
  ]),
  output: resultSchema({ repo: repoLocationSchema }),
});

/** Run the checks that come before a review, without starting one. Cached for a minute. */
export const runChecksRpc = defineRpc({
  name: "checks.run",
  input: z.object({ workspaceId: workspaceIdSchema, refresh: z.boolean().optional() }),
  output: resultSchema({
    checks: z.array(checkResultSchema),
    entireVersion: z.string().optional(),
    checkedAt: z.iso.datetime({ offset: true }),
  }),
});

export const startReviewRpc = defineRpc({
  name: "review.start",
  input: z.object({
    workspaceId: workspaceIdSchema,
    /** The agent that asked for the review; it gets the live timeline row. */
    startingAgentId: agentIdSchema.optional(),
    /**
     * Extra instructions for the reviewers, passed to `entire review --prompt` as one argument
     * (never through a shell). Only for repositories that run an Entire profile.
     */
    extraPrompt: z.string().max(20_000).optional(),
  }),
  output: resultSchema({
    run: runStateSchema,
    /**
     * For a start from an agent: whether the live row went into its timeline. `unavailable` when
     * the host cannot take plugin timeline rows, so the app shows the panel instead.
     */
    timelineRow: z.enum(["appended", "unavailable"]).optional(),
  }),
});

/** The gate's status command output for a workspace. Cached for a minute unless `refresh` is set. */
export const gateStatusRpc = defineRpc({
  name: "gate.status",
  input: z.object({ workspaceId: workspaceIdSchema, refresh: z.boolean().optional() }),
  /** `gate` is null when the repository has no status command configured. */
  output: resultSchema({ gate: gateStateSchema.nullable() }),
});

/** Stop a run the plugin started. Runs detected outside the plugin cannot be stopped. */
export const stopReviewRpc = defineRpc({
  name: "review.stop",
  input: z.object({ runId: runIdSchema }),
  output: resultSchema({ run: runStateSchema }),
});

/** Runs for a workspace, newest first, including runs detected outside the plugin. */
export const listRunsRpc = defineRpc({
  name: "runs.list",
  input: z.object({ workspaceId: workspaceIdSchema }),
  output: resultSchema({ runs: z.array(runStateSchema) }),
});

export const getRunRpc = defineRpc({
  name: "runs.get",
  input: z.object({ runId: runIdSchema }),
  output: resultSchema({ run: runStateSchema }),
});

export const runDetailSchema = z.object({
  /** Each reviewer's output (Markdown), by reviewer key. */
  reviewerOutputs: z.record(z.string(), z.string()),
  judgeText: z.string().optional(),
  outputTail: z.string().optional(),
  /** Paths that changed in the checkout during the review. */
  changedPaths: z.array(z.string()),
});
export type RunDetail = z.infer<typeof runDetailSchema>;

/** The large parts of one run, fetched on demand: reviewer outputs and changed paths. */
export const getRunDetailRpc = defineRpc({
  name: "runs.detail",
  input: z.object({ runId: runIdSchema }),
  output: resultSchema({ detail: runDetailSchema }),
});

/**
 * Send a run's findings to an agent as a prompt, for example to the implementer. The rules for
 * when a send may interrupt the agent, and what `consent` it needs, are in `send-consent.ts`:
 * `agent_busy` for a working agent without `interrupt`, `confirmation_required` for a provider
 * that cannot steer without `may-interrupt`.
 */
export const sendFindingsRpc = defineRpc({
  name: "findings.send",
  input: z.object({
    runId: runIdSchema,
    agentId: agentIdSchema,
    /** Optional text added before the findings. */
    note: z.string().max(20_000).optional(),
    /** What the person confirmed: that the send may interrupt, or "Interrupt and send". */
    consent: sendConsentSchema.optional(),
  }),
  output: resultSchema({ agentId: agentIdSchema, sentAt: z.iso.datetime({ offset: true }) }),
});

/** The exact message `findings.send` would send, for the preview. */
export const previewFindingsRpc = defineRpc({
  name: "findings.preview",
  input: z.object({ runId: runIdSchema, note: z.string().max(20_000).optional() }),
  output: resultSchema({ text: z.string() }),
});

/** The workspace panel's state. With `since` equal to the current version, only the version returns. */
export const panelStateRpc = defineRpc({
  name: "panel.state",
  input: z.object({ workspaceId: workspaceIdSchema, since: z.string().optional() }),
  output: resultSchema({ version: z.string(), state: panelStateSchema.optional() }),
});

export const repoInspectionSchema = z.object({
  repo: repoLocationSchema,
  /** `owner/name` from the git remote, else the folder name. */
  label: z.string(),
  /** Review profiles found in `.entire/settings.json` and `.entire/settings.local.json`. */
  profiles: z.array(z.string()),
  /** Whether either Entire settings file exists. */
  entireSettingsFound: z.boolean(),
});
export type RepoInspection = z.infer<typeof repoInspectionSchema>;

/** What the settings form shows under a typed path: the repository and its Entire profiles. */
export const inspectRepoRpc = defineRpc({
  name: "repo.inspect",
  input: z.object({ path: z.string().min(1).refine(isAbsolutePath, "Enter an absolute path.") }),
  output: resultSchema({ inspection: repoInspectionSchema }),
});
