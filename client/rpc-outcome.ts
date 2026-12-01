/** An RPC call's result as data. It never rejects, so a caller can show a failure instead of losing it. */
export type RpcOutcome<T> = { ok: true; value: T } | { ok: false; message: string; code?: string };

export async function settleRpc<R extends { ok: boolean }>(
  call: () => Promise<R>,
): Promise<RpcOutcome<Extract<R, { ok: true }>>> {
  try {
    const result = await call();
    if (result.ok) return { ok: true, value: result as Extract<R, { ok: true }> };
    const error = (result as { error?: { message?: unknown; code?: unknown } }).error;
    const message = typeof error?.message === "string" && error.message ? error.message : "Unknown error.";
    return { ok: false, message, ...(typeof error?.code === "string" ? { code: error.code } : {}) };
  } catch (failure) {
    return { ok: false, message: failure instanceof Error ? failure.message : String(failure) };
  }
}
