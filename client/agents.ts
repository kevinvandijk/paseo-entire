import { agentDisplayName } from "../shared/review-format";
import { copy } from "./copy";

export interface AgentChoice {
  id: string;
  title: string;
  detail: string;
  working: boolean;
  lastActiveMs: number;
}

export interface AgentLike {
  id: string;
  workspaceId?: string;
  title: string | null;
  provider: string;
  model: string | null;
  status: string;
  archivedAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  pendingPermissions?: readonly unknown[];
  updatedAt: string;
  lastUserMessageAt?: string | null;
}

/**
 * The agents of a workspace that can take a message, the default target first, then by last
 * activity. The default is the agent the review was started from, else the most recent one.
 */
export function agentChoices(agents: readonly AgentLike[], workspaceId: string, defaultAgentId?: string): AgentChoice[] {
  const choices = agents
    .filter((agent) => agent.workspaceId === workspaceId && agent.status !== "closed" && !agent.archivedAt)
    .map((agent): AgentChoice => {
      const needsInput = (agent.pendingPermissions?.length ?? 0) > 0 || agent.attentionReason === "permission";
      const working = agent.status === "running";
      const state = needsInput ? copy.send.status.attention : working ? copy.send.status.running : copy.send.status.idle;
      const lastActive = Date.parse(agent.lastUserMessageAt ?? agent.updatedAt);
      return {
        id: agent.id,
        title: agent.title?.trim() || copy.untitledAgent,
        detail: [agentDisplayName(agent.provider), agent.model, state].filter(Boolean).join(" · "),
        working,
        lastActiveMs: Number.isFinite(lastActive) ? lastActive : 0,
      };
    });
  return choices.sort((a, b) => {
    if (a.id === defaultAgentId) return -1;
    if (b.id === defaultAgentId) return 1;
    return b.lastActiveMs - a.lastActiveMs;
  });
}

