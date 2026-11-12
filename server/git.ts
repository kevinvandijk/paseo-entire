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

/** Variables that would make git look at another repository than the one in `cwd`. */
const REPOSITORY_DISCOVERY_VARIABLES = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_NAMESPACE",
  "GIT_PREFIX",
];

export function gitEnvironment(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  for (const name of REPOSITORY_DISCOVERY_VARIABLES) delete clean[name];
  clean.GIT_OPTIONAL_LOCKS = "0";
  return clean;
}

/**
 * The settings key for a repository, from its (real, absolute) git common directory.
 *
 * Every worktree shares the main checkout's common directory, so they all get the same key: the
 * main checkout path when the common directory is its `.git`, otherwise the common directory
 * itself (bare repositories, `--separate-git-dir`, submodules).
 */
export function repoKeyFromCommonDir(commonDir: string): string {
  return path.basename(commonDir) === ".git" ? path.dirname(commonDir) : commonDir;
}

async function isDirectory(directory: string): Promise<boolean> {
  try {
    return (await stat(directory)).isDirectory();
  } catch {
    return false;
  }
}

function firstLine(text: unknown): string {
  return typeof text === "string" ? (text.trim().split("\n")[0] ?? "") : "";
}

/** Resolve a checkout directory (main checkout, worktree, or a directory inside one). */
export async function resolveRepo(cwd: string): Promise<RepoLocation> {
  if (!path.isAbsolute(cwd) || !(await isDirectory(cwd))) {
    throw new RepoResolveError("not_a_git_repo", `${cwd} is not a directory.`);
  }

  let stdout: string;
  try {
    ({ stdout } = await execFileAsync(
      "git",
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--absolute-git-dir",
        "--git-common-dir",
      ],
      { cwd, env: gitEnvironment(), timeout: 10_000, maxBuffer: 64 * 1024, encoding: "utf8" },
    ));
  } catch (error) {
    const failure = error as NodeJS.ErrnoException & { stderr?: unknown };
    if (failure.code === "ENOENT") {
      throw new RepoResolveError("git_unavailable", "git was not found on the daemon's PATH.");
    }
    const reason = firstLine(failure.stderr) || failure.message;
    throw new RepoResolveError("not_a_git_repo", `${cwd} is not inside a git checkout (${reason}).`);
  }

  const [toplevel, gitDir, commonDir] = stdout.replace(/\n$/, "").split("\n");
  if (!toplevel || !gitDir || !commonDir) {
    throw new RepoResolveError("not_a_git_repo", `git did not report a checkout for ${cwd}.`);
  }

  const [realToplevel, realGitDir, realCommonDir] = await Promise.all([
    realpath(toplevel),
    realpath(gitDir),
    realpath(path.resolve(cwd, commonDir)),
  ]);

  return {
    key: repoKeyFromCommonDir(realCommonDir),
    toplevel: realToplevel,
    gitDir: realGitDir,
    commonDir: realCommonDir,
    isWorktree: realGitDir !== realCommonDir,
  };
}
