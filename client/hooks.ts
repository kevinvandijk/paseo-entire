import { useAgent, useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { PanelState } from "../shared/panel";
import { panelStateRpc } from "../shared/rpc";
import { pollIntervalMs } from "./run-view";

import { QUERY_ROOT } from "./query-keys";

export { QUERY_ROOT };

/** The current time, ticking every second while `active`, so timers count locally. */
export function useNow(active: boolean, intervalMs = 1_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return undefined;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), intervalMs);
    return () => clearInterval(timer);
  }, [active, intervalMs]);
  return now;
}

interface Snapshot {
  version: string;
  state: PanelState;
}

/**
 * The panel state, polled every 2 s while a run is active and every 10 s otherwise. A poll the
 * daemon answers as unchanged returns the same object, so idle polls do not re-render.
 */
export function usePanelState(workspaceId: string, boostUntilMs = 0) {
  const panelState = useRpc(panelStateRpc);
  const last = useRef<Snapshot | null>(null);
  return useQuery({
    queryKey: [QUERY_ROOT, "panel", workspaceId],
    queryFn: async (): Promise<PanelState> => {
      const since = last.current?.version;
      let reply = await panelState({ workspaceId, ...(since ? { since } : {}) });
      if (reply.ok && !reply.state && !last.current) reply = await panelState({ workspaceId });
      if (!reply.ok) throw new Error(reply.error.message);
      if (!reply.state) return last.current!.state;
      last.current = { version: reply.version, state: reply.state };
      return reply.state;
    },
    refetchInterval: (query) => pollIntervalMs(query.state.data?.runs, Date.now() < boostUntilMs),
    refetchIntervalInBackground: false,
  });
}

/** An agent's title, when the app knows the agent. */
export function useAgentTitle(agentId: string | undefined): string | undefined {
  const title = useAgent(agentId ?? "", (agent) => agent.title);
  return agentId && title ? title : undefined;
}

