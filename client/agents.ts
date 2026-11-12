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


export interface AgentPage {
  entries: readonly { agent: AgentLike }[];
  pageInfo: { nextCursor: string | null };
}

/** The directory is paged; stop after this many pages. */
export const MAX_AGENT_PAGES = 25;

/**
 * Every open agent of a workspace: pages through the agent directory, and fetches the default
 * recipient on its own when the pages did not include it. Rejects when the directory cannot be
 * read, so the modal can tell a failure from a workspace without agents.
 */
export async function loadWorkspaceAgents(options: {
  workspaceId: string;
  defaultAgentId?: string;
  fetchPage(cursor?: string): Promise<AgentPage>;
  fetchAgent?(agentId: string): Promise<AgentLike | null>;
}): Promise<AgentLike[]> {
  const found = new Map<string, AgentLike>();
  let cursor: string | undefined;
  for (let page = 0; page < MAX_AGENT_PAGES; page += 1) {
    const result = await options.fetchPage(cursor);
    for (const entry of result.entries) {
      const agent = entry.agent;
      if (agent.workspaceId === options.workspaceId && agent.status !== "closed" && !agent.archivedAt) found.set(agent.id, agent);
    }
    if (!result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  if (options.defaultAgentId && !found.has(options.defaultAgentId) && options.fetchAgent) {
    const agent = await options.fetchAgent(options.defaultAgentId).catch(() => null);
    if (agent && agent.workspaceId === options.workspaceId && agent.status !== "closed" && !agent.archivedAt) found.set(agent.id, agent);
  }
  return [...found.values()];
}
