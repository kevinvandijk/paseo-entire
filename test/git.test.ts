import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RepoResolveError, gitEnvironment, repoKeyFromCommonDir, resolveRepo } from "../server/git";

describe("repoKeyFromCommonDir", () => {
  it("uses the main checkout for a .git common directory", () => {
    expect(repoKeyFromCommonDir("/tmp/example-repo/.git")).toBe("/tmp/example-repo");
  });

  it("uses the common directory itself for bare and separate git directories", () => {
    expect(repoKeyFromCommonDir("/tmp/example-repo.git")).toBe("/tmp/example-repo.git");
    expect(repoKeyFromCommonDir("/tmp/super/.git/modules/example")).toBe(
      "/tmp/super/.git/modules/example",
    );
  });
});

describe("gitEnvironment", () => {
  it("drops variables that point git at another repository", () => {
    const env = gitEnvironment({
      PATH: "/usr/bin",
      GIT_DIR: "/tmp/other/.git",
      GIT_WORK_TREE: "/tmp/other",
      GIT_INDEX_FILE: "/tmp/other/.git/index",
      GIT_AUTHOR_NAME: "Example",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      GIT_AUTHOR_NAME: "Example",
      GIT_OPTIONAL_LOCKS: "0",
    });
  });
});

describe("resolveRepo", () => {
  let root: string;
  let main: string;
  let worktree: string;

  function git(cwd: string, ...args: string[]) {
    execFileSync("git", args, { cwd, env: gitEnvironment(), stdio: "pipe" });
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-entire-test-")));
    main = path.join(root, "example-repo");
    worktree = path.join(root, "example-repo-feature");
    mkdirSync(path.join(main, "src"), { recursive: true });
    git(main, "init", "--quiet", "--initial-branch=main");
    writeFileSync(path.join(main, "src", "index.ts"), "export {};\n");
    git(main, "add", ".");
    git(
      main,
      "-c",
      "user.name=Example",
      "-c",
      "user.email=example@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "-m",
      "Initial commit",
    );
    git(main, "worktree", "add", "--quiet", "-b", "feature", worktree);
  });

  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("resolves the main checkout to itself", async () => {
    const repo = await resolveRepo(main);
    expect(repo).toEqual({
      key: main,
      toplevel: main,
      gitDir: path.join(main, ".git"),
      commonDir: path.join(main, ".git"),
      isWorktree: false,
    });
  });

  it("resolves a worktree to its main checkout", async () => {
    const repo = await resolveRepo(worktree);
    expect(repo.key).toBe(main);
    expect(repo.toplevel).toBe(worktree);
    expect(repo.commonDir).toBe(path.join(main, ".git"));
    expect(repo.gitDir).toBe(path.join(main, ".git", "worktrees", path.basename(worktree)));
    expect(repo.isWorktree).toBe(true);
  });

  it("resolves a directory inside a worktree", async () => {
    const repo = await resolveRepo(path.join(worktree, "src"));
    expect(repo.key).toBe(main);
    expect(repo.toplevel).toBe(worktree);
  });

  it("ignores GIT_DIR inherited from the environment", async () => {
    const previous = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(root, "nowhere", ".git");
    try {
      expect((await resolveRepo(worktree)).key).toBe(main);
    } finally {
      if (previous === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = previous;
    }
  });

  it("rejects a directory outside any checkout", async () => {
    const outside = path.join(root, "not-a-repo");
    mkdirSync(outside, { recursive: true });
    // Keep git from finding a repository above the temporary directory.
    const previous = process.env.GIT_CEILING_DIRECTORIES;
    process.env.GIT_CEILING_DIRECTORIES = root;
    try {
      await expect(resolveRepo(outside)).rejects.toMatchObject({ code: "not_a_git_repo" });
    } finally {
      if (previous === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
      else process.env.GIT_CEILING_DIRECTORIES = previous;
    }
  });

  it("rejects missing and relative directories", async () => {
    await expect(resolveRepo(path.join(root, "missing"))).rejects.toBeInstanceOf(RepoResolveError);
    await expect(resolveRepo("example-repo")).rejects.toMatchObject({ code: "not_a_git_repo" });
  });
});
