import type { RpcErrorCode } from "../shared/rpc";
import { runChecksRpc, startReviewRpc } from "../shared/rpc";
import type { PluginAgentCommandContext } from "@getpaseo/plugin/client";
import { copy } from "./copy";
import { PANEL_ID, noteRunStarted } from "./store";

/** What a failed start tells the person (as a toast) and whether the panel opens first. */
export function startError(code: RpcErrorCode | "blocker", message: string, blockerId?: string): { message: string; openPanel: boolean } {
  switch (code) {
    case "repo_not_configured":
      return { message: copy.start.notConfigured, openPanel: true };
    case "not_a_git_repo":
      return { message: copy.start.notGit, openPanel: false };
    case "blocker":
      return { message: blockerId === "entire-missing" ? copy.start.entireMissing : copy.start.other(message), openPanel: true };
    case "run_active":
      return { message: copy.start.active, openPanel: true };
    case "invalid_input":
      return /extra prompt/i.test(message)
        ? { message: copy.start.customPrompt, openPanel: false }
        : { message: copy.start.other(message), openPanel: false };
    default:
      return { message: copy.start.other(message), openPanel: false };
  }
}

type StartContext = Pick<PluginAgentCommandContext, "rpc" | "workspace" | "agent" | "openPanel">;

/**
 * Starts a review from an agent's composer (slash command or Command Center). Success shows
 * nothing more: the row the daemon appends to the agent's timeline is the feedback. Errors are
 * thrown as short sentences, which Paseo shows as a toast.
 */
export async function startFromAgent(context: StartContext, extraPrompt?: string) {
  const workspaceId = context.workspace.id;
  const open = () => context.openPanel(PANEL_ID, { location: "explorer" });
  const fail = (failure: { message: string; openPanel: boolean }): never => {
    if (failure.openPanel) open();
    throw new Error(failure.message);
  };

  const checks = await context.rpc(runChecksRpc, { workspaceId });
  if (!checks.ok) {
    if (checks.error.code === "repo_not_configured" || checks.error.code === "not_a_git_repo") {
      fail(startError(checks.error.code, checks.error.message));
    }
  } else {
    const blocker = checks.checks.find((check) => check.level === "blocker");
    if (blocker) fail(startError("blocker", blocker.title, blocker.id));
  }

  const prompt = extraPrompt?.trim();
  const started = await context.rpc(startReviewRpc, {
    workspaceId,
    startingAgentId: context.agent.id,
    ...(prompt ? { extraPrompt: prompt } : {}),
  });
  if (!started.ok) fail(startError(started.error.code, started.error.message));
  else {
    // The workspace's panels refetch now instead of on their next idle poll.
    noteRunStarted(workspaceId);
    if (started.timelineRow === "unavailable") open();
  }
}
