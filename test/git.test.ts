import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { RepoResolveError, gitEnvironment, repoKeyFrom, resolveRepo } from "../server/git";

describe("repoKeyFrom", () => {
  it("uses the checkout that contains a .git common directory", () => {
    expect(repoKeyFrom({ commonDir: "/tmp/example-repo/.git" })).toBe("/tmp/example-repo");
  });

  it("uses core.worktree when the common directory records it", () => {
    expect(
      repoKeyFrom({ commonDir: "/tmp/super/.git/modules/example", coreWorktree: "../../../example" }),
    ).toBe("/tmp/super/example");
    expect(repoKeyFrom({ commonDir: "/tmp/store.git", coreWorktree: "/tmp/checkout" })).toBe(
      "/tmp/checkout",
    );
  });

  it("uses the common directory of a bare repository, even one named .git", () => {
    expect(repoKeyFrom({ commonDir: "/tmp/store/.git", bare: true })).toBe("/tmp/store/.git");
    expect(repoKeyFrom({ commonDir: "/tmp/store/.git", bare: false })).toBe("/tmp/store");
  });

  it("falls back to the common directory when no checkout is recorded", () => {
    expect(repoKeyFrom({ commonDir: "/tmp/example-repo.git" })).toBe("/tmp/example-repo.git");
  });
});

describe("gitEnvironment", () => {
  it("drops inherited git variables except the user's config file choices", () => {
    const env = gitEnvironment({
      PATH: "/usr/bin",
      HOME: "/tmp/example-home",
      GIT_DIR: "/tmp/other/.git",
      GIT_WORK_TREE: "/tmp/other",
      GIT_INDEX_FILE: "/tmp/other/.git/index",
      GIT_CEILING_DIRECTORIES: "/tmp/example-repo",
      GIT_CONFIG_PARAMETERS: "'core.worktree'='/tmp/other'",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.worktree",
      GIT_CONFIG_VALUE_0: "/tmp/other",
      GIT_CONFIG_GLOBAL: "/tmp/example-home/.gitconfig-work",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/tmp/example-home",
      GIT_CONFIG_GLOBAL: "/tmp/example-home/.gitconfig-work",
      GIT_CONFIG_SYSTEM: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_OPTIONAL_LOCKS: "0",
    });
  });
});

describe("resolveRepo", () => {
  let root: string;
  let main: string;
  let worktree: string;
  const savedEnv = { ...process.env };

  /**
   * Fixture git commands ignore the developer's global and system config (hooks, templates,
   * signing), so a global `core.hooksPath` cannot break them. The resolver under test still uses
   * the production environment.
   */
  function fixtureEnvironment(): NodeJS.ProcessEnv {
    return { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  }

  function git(cwd: string, ...args: string[]) {
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Example",
        "-c",
        "user.email=example@example.com",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "init.defaultBranch=main",
        "-c",
        "protocol.file.allow=always",
        ...args,
      ],
      { cwd, env: fixtureEnvironment(), stdio: "pipe" },
    );
  }

  function makeRepo(directory: string, ...initArgs: string[]) {
    mkdirSync(path.join(directory, "src"), { recursive: true });
    git(directory, "init", "--quiet", ...initArgs);
    writeFileSync(path.join(directory, "src", "index.ts"), "export {};\n");
    git(directory, "add", ".");
    git(directory, "commit", "--quiet", "-m", "Initial commit");
  }

  beforeAll(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-entire-test-")));
    main = path.join(root, "example-repo");
    worktree = path.join(root, "example-repo-feature");
    makeRepo(main);
    git(main, "worktree", "add", "--quiet", "-b", "feature", worktree);
  });

  afterEach(() => {
    for (const name of Object.keys(process.env)) {
      if (!(name in savedEnv)) delete process.env[name];
    }
    Object.assign(process.env, savedEnv);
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

  it("resolves a submodule and its worktrees to the submodule checkout", async () => {
    const library = path.join(root, "library");
    const superproject = path.join(root, "superproject");
    const submoduleWorktree = path.join(root, "library-feature");
    makeRepo(library);
    makeRepo(superproject);
    git(superproject, "submodule", "add", "--quiet", library, "vendor/library");
    git(superproject, "commit", "--quiet", "-m", "Add submodule");
    const submodule = path.join(superproject, "vendor", "library");
    git(submodule, "worktree", "add", "--quiet", "-b", "feature", submoduleWorktree);

    const fromCheckout = await resolveRepo(path.join(submodule, "src"));
    expect(fromCheckout).toMatchObject({
      key: submodule,
      toplevel: submodule,
      commonDir: path.join(superproject, ".git", "modules", "vendor", "library"),
      isWorktree: false,
    });
    const fromWorktree = await resolveRepo(submoduleWorktree);
    expect(fromWorktree).toMatchObject({ key: submodule, toplevel: submoduleWorktree, isWorktree: true });
    // The superproject is a repository of its own.
    expect((await resolveRepo(superproject)).key).toBe(superproject);
  });

  it("gives a --separate-git-dir repository one key for all its worktrees", async () => {
    const checkout = path.join(root, "separate-checkout");
    const store = path.join(root, "separate-store.git");
    const linked = path.join(root, "separate-feature");
    makeRepo(checkout, `--separate-git-dir=${store}`);
    git(checkout, "worktree", "add", "--quiet", "-b", "feature", linked);

    const fromCheckout = await resolveRepo(checkout);
    const fromWorktree = await resolveRepo(linked);
    // Git records no path back to the checkout, so the shared git directory is the key.
    expect(fromCheckout.key).toBe(store);
    expect(fromWorktree.key).toBe(store);
    expect(fromCheckout.toplevel).toBe(checkout);
  });

  it("keys worktrees of a bare repository by the bare repository and rejects the bare repository", async () => {
    const bare = path.join(root, "bare.git");
    const linked = path.join(root, "bare-feature");
    git(root, "clone", "--quiet", "--bare", main, bare);
    git(bare, "worktree", "add", "--quiet", "-b", "bare-feature", linked);

    expect(await resolveRepo(linked)).toMatchObject({ key: bare, toplevel: linked, isWorktree: true });
    await expect(resolveRepo(bare)).rejects.toMatchObject({ code: "not_a_git_repo" });
  });

  it("keys a bare repository named .git by itself, not by its parent directory", async () => {
    const store = path.join(root, "store");
    const bare = path.join(store, ".git");
    const linked = path.join(store, "main");
    mkdirSync(store);
    git(root, "clone", "--quiet", "--bare", main, bare);
    git(bare, "worktree", "add", "--quiet", "-b", "store-main", linked);

    expect(await resolveRepo(linked)).toMatchObject({ key: bare, toplevel: linked, commonDir: bare, isWorktree: true });
    expect((await resolveRepo(path.join(linked, "src"))).key).toBe(bare);
    // A normal checkout's .git still keys by its checkout.
    expect((await resolveRepo(main)).key).toBe(main);
  });

  it("builds fixtures despite a hostile global git config", () => {
    const hooks = path.join(root, "hostile-hooks");
    mkdirSync(hooks);
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
    chmodSync(path.join(hooks, "pre-commit"), 0o755);
    const globalConfig = path.join(root, "hostile-gitconfig");
    writeFileSync(globalConfig, `[core]\n\thooksPath = ${hooks}\n[commit]\n\tgpgsign = true\n`);
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    expect(() => makeRepo(path.join(root, "hostile-repo"))).not.toThrow();
  });

  it("ignores inherited variables that point git elsewhere or stop discovery", async () => {
    process.env.GIT_DIR = path.join(root, "nowhere", ".git");
    process.env.GIT_WORK_TREE = path.join(root, "nowhere");
    process.env.GIT_CEILING_DIRECTORIES = worktree;
    const repo = await resolveRepo(path.join(worktree, "src"));
    expect(repo.key).toBe(main);
    expect(repo.toplevel).toBe(worktree);
  });

  it("ignores inherited and malformed config injection", async () => {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "core.worktree";
    process.env.GIT_CONFIG_VALUE_0 = path.join(root, "nowhere");
    expect((await resolveRepo(worktree)).key).toBe(main);

    process.env.GIT_CONFIG_COUNT = "2";
    delete process.env.GIT_CONFIG_KEY_0;
    process.env.GIT_CONFIG_PARAMETERS = "not valid";
    expect((await resolveRepo(worktree)).key).toBe(main);
  });

  it("rejects a directory outside any checkout", async () => {
    const outside = path.join(root, "not-a-repo");
    mkdirSync(outside, { recursive: true });
    await expect(resolveRepo(outside)).rejects.toMatchObject({ code: "not_a_git_repo" });
  });

  it("rejects missing and relative directories", async () => {
    await expect(resolveRepo(path.join(root, "missing"))).rejects.toBeInstanceOf(RepoResolveError);
    await expect(resolveRepo("example-repo")).rejects.toMatchObject({ code: "not_a_git_repo" });
  });

  it("reports a missing git binary", async () => {
    process.env.PATH = path.join(root, "no-tools");
    await expect(resolveRepo(main)).rejects.toMatchObject({ code: "git_unavailable" });
  });
});
