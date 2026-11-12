import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { RepoLocation } from "../shared/rpc";

const execFileAsync = promisify(execFile);

export type RepoResolveErrorCode = "not_a_git_repo" | "git_unavailable";

export class RepoResolveError extends Error {
  constructor(
    readonly code: RepoResolveErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RepoResolveError";
  }
}

/**
 * Inherited `GIT_*` variables can point git at another repository (`GIT_DIR`, `GIT_WORK_TREE`),
 * stop discovery (`GIT_CEILING_DIRECTORIES`) or inject configuration (`GIT_CONFIG_PARAMETERS`,
 * `GIT_CONFIG_COUNT` with `GIT_CONFIG_KEY_n`/`GIT_CONFIG_VALUE_n`). The daemon can inherit them,
 * for example when it was started from a git hook, so every one is dropped except the variables
 * that choose the user's own global and system config files.
 */
const KEPT_GIT_VARIABLES = new Set(["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"]);

export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.startsWith("GIT_") && !KEPT_GIT_VARIABLES.has(name)) continue;
    clean[name] = value;
  }
  clean.GIT_OPTIONAL_LOCKS = "0";
  return clean;
}

const GIT_TIMEOUT_MS = 10_000;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: gitEnvironment(),
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 64 * 1024,
    encoding: "utf8",
  });
  return stdout;
}

/** An `execFile` failure: `code` is an errno string when git did not start, else its exit code. */
type GitFailure = Error & { code?: string | number; stderr?: unknown };

function isMissingGit(error: unknown): boolean {
  return (error as GitFailure).code === "ENOENT";
}

function firstLine(text: unknown): string {
  return typeof text === "string" ? (text.trim().split("\n")[0] ?? "") : "";
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

async function realpathOrResolved(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return path.resolve(target);
  }
}

/** What the shared git directory records about the repository's main checkout. */
export interface CommonDirFacts {
  /** The real, absolute common git directory. */
  commonDir: string;
  /** `core.worktree` from the common directory's config, as written there. */
  coreWorktree?: string;
  /** `core.bare` from the common directory's config. */
  bare?: boolean;
}

/**
 * The settings key for a repository. It depends only on the shared git directory, so the main
 * checkout and every linked worktree get the same key:
 *
 * - `core.worktree` recorded in the common directory (submodules): that checkout.
 * - A bare repository: the common directory itself, even when it is named `.git` (a bare
 *   repository at `store/.git` with linked worktrees has no main checkout at `store`).
 * - A non-bare common directory named `.git`: the checkout that contains it.
 * - Otherwise (`--separate-git-dir`): the common directory itself. Git does not record where such
 *   a repository's main checkout is (`git worktree list` reports the git directory as the main
 *   worktree too), so a linked worktree cannot find it.
 */
export function repoKeyFrom({ commonDir, coreWorktree, bare }: CommonDirFacts): string {
  if (coreWorktree) return path.resolve(commonDir, coreWorktree);
  if (bare) return commonDir;
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
}

/** One value from the common directory's own config file; undefined when it is not set. */
async function readCommonConfig(
  cwd: string,
  commonDir: string,
  key: string,
  type?: "bool",
): Promise<string | undefined> {
  try {
    const value = await git(cwd, [
      "config",
      "--file",
      path.join(commonDir, "config"),
      ...(type ? [`--type=${type}`] : []),
      "--get",
      key,
    ]);
    return value.trim() || undefined;
  } catch (error) {
    // `git config --get` exits with 1 when the key is not set.
    if ((error as GitFailure).code === 1) return undefined;
    throw error;
  }
}

/**
 * Resolve a checkout directory (a main checkout, a linked worktree, or a directory inside one).
 * A bare repository itself is rejected: it has no checkout to review.
 */
export async function resolveRepo(cwd: string): Promise<RepoLocation> {
  if (!path.isAbsolute(cwd) || !(await isDirectory(cwd))) {
    throw new RepoResolveError("not_a_git_repo", `${cwd} is not a directory.`);
  }

  let toplevel: string | undefined;
  let gitDir: string | undefined;
  let commonDir: string | undefined;
  try {
    const stdout = await git(cwd, [
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--absolute-git-dir",
      "--git-common-dir",
    ]);
    [toplevel, gitDir, commonDir] = stdout.replace(/\n$/, "").split("\n");
  } catch (error) {
    if (isMissingGit(error)) {
      throw new RepoResolveError("git_unavailable", "git was not found on the daemon's PATH.");
    }
    const reason = firstLine((error as GitFailure).stderr) || (error as Error).message;
    throw new RepoResolveError("not_a_git_repo", `${cwd} is not inside a git checkout (${reason}).`);
  }
  if (!toplevel || !gitDir || !commonDir) {
    throw new RepoResolveError("not_a_git_repo", `git did not report a checkout for ${cwd}.`);
  }

  const [realToplevel, realGitDir, realCommonDir] = await Promise.all([
    realpath(toplevel),
    realpath(gitDir),
    realpath(path.resolve(cwd, commonDir)),
  ]);

  let coreWorktree: string | undefined;
  let bare: boolean;
  try {
    coreWorktree = await readCommonConfig(cwd, realCommonDir, "core.worktree");
    bare = (await readCommonConfig(cwd, realCommonDir, "core.bare", "bool")) === "true";
  } catch (error) {
    if (isMissingGit(error)) {
      throw new RepoResolveError("git_unavailable", "git was not found on the daemon's PATH.");
    }
    const reason = firstLine((error as GitFailure).stderr) || (error as Error).message;
    throw new RepoResolveError("not_a_git_repo", `Could not read the git config of ${cwd} (${reason}).`);
  }

  return {
    key: await realpathOrResolved(repoKeyFrom({ commonDir: realCommonDir, coreWorktree, bare })),
    toplevel: realToplevel,
    gitDir: realGitDir,
    commonDir: realCommonDir,
    isWorktree: realGitDir !== realCommonDir,
  };
}
