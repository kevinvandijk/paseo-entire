import { readlink } from "node:fs/promises";
import type { CommandRunner } from "./command";

/**
 * The current directory of other processes: `/proc/<pid>/cwd` on Linux, `lsof` on macOS.
 * Processes that cannot be read (gone, other users) are left out.
 */

/** Parses `lsof -a -p <pids> -d cwd -Fn` field output (`p<pid>`, `fcwd`, `n<path>` lines). */
export function parseLsofCwd(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | undefined;
  // Only newline-terminated fields are complete; a cut-off path must not name another directory.
  const complete = output.slice(0, output.lastIndexOf("\n") + 1);
  for (const line of complete.split("\n")) {
    if (line.startsWith("p")) {
      const value = Number(line.slice(1));
      pid = Number.isInteger(value) ? value : undefined;
    } else if (line.startsWith("n") && pid !== undefined && !cwds.has(pid)) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

export type ProcessCwdReader = (pids: readonly number[]) => Promise<Map<number, string>>;

export function createProcessCwdReader(
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
): ProcessCwdReader {
  return async (pids) => {
    if (pids.length === 0) return new Map();
    if (platform === "linux") {
      const entries = await Promise.all(
        pids.map(async (pid) => {
          try {
            return [pid, await readlink(`/proc/${pid}/cwd`)] as const;
          } catch {
            return undefined;
          }
        }),
      );
      return new Map(entries.filter((entry) => entry !== undefined));
    }
    const result = await run(["lsof", "-a", "-p", pids.join(","), "-d", "cwd", "-Fn"], {
      cwd: "/",
      env: { PATH: "/usr/sbin:/usr/bin:/bin:/sbin", LC_ALL: "C" },
      timeoutMs: 10_000,
    });
    // lsof exits 1 when some processes are gone; what it printed is still valid.
    return parseLsofCwd(result.stdout);
  };
}
