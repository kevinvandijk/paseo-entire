import { z } from "zod";

/**
 * When sending findings may interrupt an agent, and what the person has to confirm first.
 *
 * Paseo's send has no option that queues behind a running turn: `interrupt` replaces the turn,
 * and `steer` adds the message to it only when the agent's provider can steer, replacing the
 * turn otherwise. A status check cannot make the send atomic, so:
 * - an agent whose provider can steer takes a send without confirmation (if it starts working
 *   in the meantime, the message steers its turn, never replaces it);
 * - for any other provider the person confirms that sending may interrupt the agent if it starts
 *   working first;
 * - a working agent always needs "Interrupt and send".
 */

/** `may-interrupt`: confirmed for an idle agent. `interrupt`: "Interrupt and send" for a working one. */
export const sendConsentSchema = z.enum(["may-interrupt", "interrupt"]);
export type SendConsent = z.infer<typeof sendConsentSchema>;

/**
 * Whether an agent's provider takes a message into a running turn without replacing it. Paseo
 * 0.15 does not expose this to plugins; a capability flag that is missing or unreadable counts as
 * no, so sends stay on the side of asking.
 */
export function canSteer(capabilities: unknown): boolean {
  if (capabilities === null || typeof capabilities !== "object") return false;
  const flags = capabilities as Record<string, unknown>;
  return flags.supportsSteering === true || flags.supportsTurnSteering === true;
}

export type SendDecision =
  | { kind: "send"; behavior: "steer" | "interrupt" }
  | { kind: "busy" }
  | { kind: "confirm" };

export function decideSend(agent: { working: boolean; canSteer: boolean }, consent?: SendConsent): SendDecision {
  if (consent === "interrupt") return { kind: "send", behavior: "interrupt" };
  if (agent.working) return { kind: "busy" };
  if (!agent.canSteer && consent !== "may-interrupt") return { kind: "confirm" };
  return { kind: "send", behavior: "steer" };
}

/** What the modal asks before sending to this agent. */
export function requiredConsent(agent: { working: boolean; canSteer: boolean }): SendConsent | undefined {
  if (agent.working) return "interrupt";
  return agent.canSteer ? undefined : "may-interrupt";
}
