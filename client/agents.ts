import { agentDisplayName } from "../shared/review-format";
import { canSteer } from "../shared/send-consent";
import { copy } from "./copy";

export interface AgentChoice {
  id: string;
  title: string;
  detail: string;
  working: boolean;
  /** Whether a send can steer its turn instead of replacing it (see `send-consent.ts`). */
  canSteer: boolean;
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
  capabilities?: unknown;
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
        canSteer: canSteer(agent.capabilities),
        lastActiveMs: Number.isFinite(lastActive) ? lastActive : 0,
      };
    });
  return choices.sort((a, b) => {
    if (a.id === defaultAgentId) return -1;
    if (b.id === defaultAgentId) return 1;
    return b.lastActiveMs - a.lastActiveMs;
  });
}

/**
 * The agent to select after the list loads: the one already selected while it is still listed,
 * else the first (the default target). An agent closed since the last load is not kept.
 */
export function keptSelection(current: string | null, list: readonly Pick<AgentChoice, "id">[]): string | null {
  if (current !== null && list.some((agent) => agent.id === current)) return current;
  return list[0]?.id ?? null;
}

export interface AgentPage {
  entries: readonly { agent: AgentLike }[];
  pageInfo: { nextCursor: string | null };
}

/** The directory is paged; stop after this many pages. */
export const MAX_AGENT_PAGES = 25;

export interface WorkspaceAgents {
  agents: AgentLike[];
  /** The directory had more pages than were read: other agents may be missing. */
  partial: boolean;
}

/**
 * Every open agent of a workspace: pages through the agent directory (at most
 * `MAX_AGENT_PAGES` pages, then reports the list as partial), and fetches the default recipient
 * on its own when the pages did not include it. Rejects when the directory cannot be read, so
 * the modal can tell a failure from a workspace without agents.
 */
export async function loadWorkspaceAgents(options: {
  workspaceId: string;
  defaultAgentId?: string;
  fetchPage(cursor?: string): Promise<AgentPage>;
  fetchAgent?(agentId: string): Promise<AgentLike | null>;
}): Promise<WorkspaceAgents> {
  const found = new Map<string, AgentLike>();
  const open = (agent: AgentLike) => agent.workspaceId === options.workspaceId && agent.status !== "closed" && !agent.archivedAt;
  let cursor: string | undefined;
  let partial = false;
  for (let page = 0; ; page += 1) {
    if (page === MAX_AGENT_PAGES) {
      partial = true;
      break;
    }
    const result = await options.fetchPage(cursor);
    for (const entry of result.entries) if (open(entry.agent)) found.set(entry.agent.id, entry.agent);
    if (!result.pageInfo.nextCursor) break;
    cursor = result.pageInfo.nextCursor;
  }
  if (options.defaultAgentId && !found.has(options.defaultAgentId) && options.fetchAgent) {
    const agent = await options.fetchAgent(options.defaultAgentId).catch(() => null);
    if (agent && open(agent)) found.set(agent.id, agent);
  }
  return { agents: [...found.values()], partial };
}
