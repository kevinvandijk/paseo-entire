import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitEnvironment } from "../git";

const execFileAsync = promisify(execFile);

const TIMEOUT_MS = 10_000;

/** The daemon's environment without git overrides or a parent Claude Code session's variables. */
function cleanEnvironment(): NodeJS.ProcessEnv {
  const env = gitEnvironment();
  for (const name of Object.keys(env)) {
    if (name === "CLAUDECODE" || name.startsWith("CLAUDE_CODE_")) delete env[name];
  }
  return env;
}

/** The checkout's `HEAD` commit, or undefined when git cannot tell. */
export async function readHeadCommit(checkout: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", "HEAD"], {
      cwd: checkout,
      env: gitEnvironment(),
      timeout: TIMEOUT_MS,
      maxBuffer: 64 * 1024,
      encoding: "utf8",
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/** `entire session list --json` in the checkout, parsed. Rejects with `code: "ENOENT"` without Entire. */
export function entireSessionLister(checkout: string): () => Promise<unknown> {
  return async () => {
    const { stdout } = await execFileAsync("entire", ["session", "list", "--json"], {
      cwd: checkout,
      env: cleanEnvironment(),
      timeout: TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      encoding: "utf8",
    });
    return JSON.parse(stdout) as unknown;
  };
}
