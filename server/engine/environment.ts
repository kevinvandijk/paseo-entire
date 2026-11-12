import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import path from "node:path";

/**
 * The environment review commands run with.
 *
 * The daemon can inherit an agent session's variables (for example when it was started from a
 * Claude Code or Codex session). Passed on, they leak into every reviewer and the judge: the
 * parent's session id, messaging socket and effort level. Those are removed, along with
 * Entire's own reviewer markers and git variables that would point at another repository.
 *
 * Kept on purpose: provider and authentication settings that reviewers need to run at all
 * (for example `CLAUDE_CODE_USE_BEDROCK` or `CLAUDE_CODE_OAUTH_TOKEN`), and `CODEX_HOME`.
 */

const SCRUBBED_NAMES = new Set([
  "CLAUDECODE",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
  "CODEX_SANDBOX",
  "CODEX_SANDBOX_NETWORK_DISABLED",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "CODEX_CI",
  "CODEX_INTERNAL_ORIGINATOR_OVERRIDE",
  "PASEO_AGENT_ID",
  "PASEO_AGENT_CWD",
]);

const SCRUBBED_PREFIXES = ["CLAUDE_CODE_", "CLAUDE_AGENT_SDK_", "ENTIRE_REVIEW_", "GIT_"];

/** Configuration a Claude Code reviewer may need; everything else under CLAUDE_CODE_ is session state. */
const KEPT_NAMES = new Set([
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_API_KEY_HELPER_TTL_MS",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_SSH",
  "GIT_SSH_COMMAND",
  "GIT_ASKPASS",
]);

export function isScrubbedVariable(name: string): boolean {
  if (KEPT_NAMES.has(name)) return false;
  if (SCRUBBED_NAMES.has(name)) return true;
  return SCRUBBED_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/** The daemon's PATH with the configured extra directories in front, without duplicates. */
export function effectivePath(basePath: string | undefined, extraPath: readonly string[]): string {
  const entries = [...extraPath, ...(basePath ?? "").split(path.delimiter)];
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const entry of entries) {
    if (entry === "" || seen.has(entry)) continue;
    seen.add(entry);
    kept.push(entry);
  }
  return kept.join(path.delimiter);
}

export function reviewEnvironment(
  base: NodeJS.ProcessEnv,
  extraPath: readonly string[],
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    if (value === undefined || isScrubbedVariable(name)) continue;
    env[name] = value;
  }
  env.PATH = effectivePath(base.PATH, extraPath);
  return env;
}

/** Finds an executable the way a direct exec would: a path with a slash as is, else on PATH. */
export async function resolveExecutable(
  program: string,
  options: { pathValue: string | undefined; cwd: string },
): Promise<string | null> {
  const candidates = program.includes("/")
    ? [path.resolve(options.cwd, program)]
    : (options.pathValue ?? "")
        .split(path.delimiter)
        .filter((entry) => entry !== "")
        .map((entry) => path.join(entry, program));
  for (const candidate of candidates) {
    try {
      if (!(await stat(candidate)).isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}
