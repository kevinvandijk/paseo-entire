import { type Stats, closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import path from "node:path";
import { type RpcErrorCode, rpcErrorCodeSchema } from "../shared/rpc";

/**
 * Fault injection for the UI test harness (scripts/ui-test), so it can render the plugin's error
 * states. It does nothing unless the daemon runs on a harness test home:
 *
 * - PASEO_ENTIRE_UI_TEST_FAULTS is set and names `<PASEO_HOME>/fake/faults.json`, exactly;
 * - PASEO_HOME holds the harness's ownership marker, naming that same home, and no removal of it
 *   has begun;
 * - `fake` in it is a real folder, not a symlink.
 *
 * The faults file's entries, keyed by RPC handler name, add a delay and/or a typed failure before
 * the handler runs:
 *
 *   { "gate.status": { "fail": { "code": "internal", "message": "…" } },
 *     "findings.preview": { "delayMs": 30000 } }
 *
 * The marker and the faults file are read only as small regular files with one link, opened
 * without following a symlink or blocking (a FIFO is refused, not waited on), and kept until their
 * identity, size or times change, so an RPC with no fault costs a few `lstat` calls. A missing,
 * oversized or unreadable file, or an entry this cannot use, injects nothing.
 */
export const TEST_FAULTS_VARIABLE = "PASEO_ENTIRE_UI_TEST_FAULTS";

/** The harness's ownership marker in its test home (see scripts/ui-test/fake/harness.cjs). */
const MARKER_NAME = ".paseo-entire-ui-test";
const HARNESS = "paseo-entire-ui-test";
const MAX_MARKER_BYTES = 4 * 1024;
export const MAX_FAULTS_BYTES = 64 * 1024;
const MAX_DELAY_MS = 120_000;
const MAX_MESSAGE_LENGTH = 300;
const MAX_CACHED_FILES = 16;

export interface TestFault {
  delayMs: number;
  failure?: { code: RpcErrorCode; message: string };
}

const cache = new Map<string, { signature: string; value: unknown }>();

function signature(stats: Stats): string {
  return `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
}

function smallRegularFile(stats: Stats, maxBytes: number): boolean {
  return stats.isFile() && stats.nlink === 1 && stats.size <= maxBytes;
}

/** The file's text when it is a small regular file with one link, read without following a symlink or blocking. */
function readSmallFile(file: string, maxBytes: number): { text: string; signature: string } | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const stats = fstatSync(fd);
    if (!smallRegularFile(stats, maxBytes)) return undefined;
    // One byte more than allowed, to notice a file that grew since the check.
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const read = readSync(fd, buffer, length, buffer.length - length, null);
      if (read === 0) break;
      length += read;
      if (length > maxBytes) return undefined;
    }
    return { text: buffer.subarray(0, length).toString("utf8"), signature: signature(stats) };
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** The file's parsed JSON, read again only when the file changed; undefined when it cannot be used. */
function cachedJson(file: string, maxBytes: number): unknown {
  let stats: Stats;
  try {
    stats = lstatSync(file);
  } catch {
    cache.delete(file);
    return undefined;
  }
  if (!smallRegularFile(stats, maxBytes)) {
    cache.delete(file);
    return undefined;
  }
  const hit = cache.get(file);
  if (hit && hit.signature === signature(stats)) return hit.value;
  const read = readSmallFile(file, maxBytes);
  let value: unknown;
  try {
    value = read ? JSON.parse(read.text) : undefined;
  } catch {
    value = undefined;
  }
  if (cache.size >= MAX_CACHED_FILES) cache.clear();
  // Keyed by what was read, so a change between the lstat and the read is noticed next time.
  if (read) cache.set(file, { signature: read.signature, value });
  else cache.delete(file);
  return value;
}

/** The faults file, when the daemon runs on a harness test home that names it; otherwise undefined. */
function faultsFile(env: NodeJS.ProcessEnv): string | undefined {
  const named = env[TEST_FAULTS_VARIABLE];
  const home = env.PASEO_HOME;
  if (!named || !home || !path.isAbsolute(home)) return undefined;
  const fakeDir = path.join(home, "fake");
  const file = path.join(fakeDir, "faults.json");
  if (named !== file) return undefined;
  const marker = cachedJson(path.join(home, MARKER_NAME), MAX_MARKER_BYTES) as
    | { harness?: unknown; home?: unknown; removing?: unknown }
    | undefined;
  if (!marker || typeof marker !== "object" || marker.harness !== HARNESS || marker.home !== home || marker.removing === true) {
    return undefined;
  }
  try {
    if (!lstatSync(fakeDir).isDirectory()) return undefined;
  } catch {
    return undefined;
  }
  return file;
}

export function testFault(rpc: string, env: NodeJS.ProcessEnv = process.env): TestFault | undefined {
  if (!env[TEST_FAULTS_VARIABLE]) return undefined;
  const file = faultsFile(env);
  if (!file) return undefined;
  const faults = cachedJson(file, MAX_FAULTS_BYTES);
  const entry = faults && typeof faults === "object" && Object.hasOwn(faults, rpc) ? (faults as Record<string, unknown>)[rpc] : undefined;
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
