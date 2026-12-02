import { readFileSync } from "node:fs";
import { type RpcErrorCode, rpcErrorCodeSchema } from "../shared/rpc";

/**
 * Fault injection for the UI test harness (scripts/ui-test), so it can render the plugin's error
 * states. Inert unless the daemon's environment has PASEO_ENTIRE_UI_TEST_FAULTS, which only the
 * harness sets, for its isolated test daemon. That variable names a JSON file whose entries,
 * keyed by RPC handler name, add a delay and/or a typed failure before the handler runs:
 *
 *   { "gate.status": { "fail": { "code": "internal", "message": "…" } },
 *     "findings.preview": { "delayMs": 30000 } }
 *
 * A missing or unreadable file, or an entry it cannot use, injects nothing.
 */
export const TEST_FAULTS_VARIABLE = "PASEO_ENTIRE_UI_TEST_FAULTS";

const MAX_DELAY_MS = 120_000;
const MAX_MESSAGE_LENGTH = 300;

export interface TestFault {
  delayMs: number;
  failure?: { code: RpcErrorCode; message: string };
}

export function testFault(rpc: string, env: NodeJS.ProcessEnv = process.env): TestFault | undefined {
  const file = env[TEST_FAULTS_VARIABLE];
  if (!file) return undefined;
  let entry: unknown;
  try {
    const faults: unknown = JSON.parse(readFileSync(file, "utf8"));
    entry = faults && typeof faults === "object" ? (faults as Record<string, unknown>)[rpc] : undefined;
  } catch {
    return undefined;
  }
  if (!entry || typeof entry !== "object") return undefined;
  const { delayMs, fail } = entry as { delayMs?: unknown; fail?: { code?: unknown; message?: unknown } | null };
  const delay = typeof delayMs === "number" && Number.isFinite(delayMs) ? Math.min(Math.max(0, delayMs), MAX_DELAY_MS) : 0;
  const code = rpcErrorCodeSchema.safeParse(fail?.code);
  const failure = code.success
    ? {
        code: code.data,
        message:
          typeof fail?.message === "string" && fail.message ? fail.message.slice(0, MAX_MESSAGE_LENGTH) : "Injected for the UI test.",
      }
    : undefined;
  if (delay === 0 && !failure) return undefined;
  return { delayMs: delay, ...(failure ? { failure } : {}) };
}
