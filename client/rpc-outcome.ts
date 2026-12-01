/** An RPC call's result as data. It never rejects, so a caller can show a failure instead of losing it. */
export type RpcOutcome<T> = { ok: true; value: T } | { ok: false; message: string };

export async function settleRpc<R extends { ok: boolean }>(
  call: () => Promise<R>,
): Promise<RpcOutcome<Extract<R, { ok: true }>>> {
  try {
    const result = await call();
    if (result.ok) return { ok: true, value: result as Extract<R, { ok: true }> };
    const message = (result as { error?: { message?: unknown } }).error?.message;
    return { ok: false, message: typeof message === "string" && message ? message : "Unknown error." };
  } catch (failure) {
    return { ok: false, message: failure instanceof Error ? failure.message : String(failure) };
  }
}
