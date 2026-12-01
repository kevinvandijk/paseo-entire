import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  effectivePath,
  isScrubbedVariable,
  resolveExecutable,
  reviewEnvironment,
} from "../../server/engine/environment";

describe("reviewEnvironment", () => {
  it("removes agent session variables and keeps the rest", () => {
    const env = reviewEnvironment(
      {
        HOME: "/tmp/example-home",
        PATH: "/usr/bin:/bin",
        LANG: "en_US.UTF-8",
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-000000000001",
        CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/example.sock",
        CLAUDE_CODE_ENTRYPOINT: "sdk-cli",
        CLAUDE_CODE_CHILD_SESSION: "1",
        CLAUDE_EFFORT: "high",
        CLAUDE_PID: "123",
        CODEX_SANDBOX: "seatbelt",
        CODEX_THREAD_ID: "thread-1",
        CODEX_HOME: "/tmp/example-home/.codex",
        PASEO_AGENT_ID: "agent-1",
        PASEO_AGENT_CWD: "/tmp/example-repo",
        PASEO_AGENT_SOMETHING_NEW: "1",
        PASEO_WORKTREE_PATH: "/tmp/example-repo",
        PASEO_SERVICE_WEB_URL: "http://web.localhost",
        PASEO_BRANCH_NAME: "feature",
        PASEO_HOME: "/tmp/example-home/.paseo",
        CODEX_SANDBOX_NETWORK_DISABLED: "1",
        CLAUDE_PROJECT_DIR: "/tmp/example-repo",
        ENTIRE_REVIEW_SESSION: "1",
        ENTIRE_REVIEW_AGENT: "codex",
        GIT_DIR: "/tmp/other/.git",
        GIT_CONFIG_GLOBAL: "/tmp/example-home/.gitconfig",
        CLAUDE_CODE_USE_BEDROCK: "1",
        CLAUDE_CODE_OAUTH_TOKEN: "token-value",
        ANTHROPIC_API_KEY: "key-value",
      },
      ["/opt/tools/bin"],
    );
    expect(env).toEqual({
      HOME: "/tmp/example-home",
      PATH: "/opt/tools/bin:/usr/bin:/bin",
      LANG: "en_US.UTF-8",
      CODEX_HOME: "/tmp/example-home/.codex",
      PASEO_HOME: "/tmp/example-home/.paseo",
      GIT_CONFIG_GLOBAL: "/tmp/example-home/.gitconfig",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_OAUTH_TOKEN: "token-value",
      ANTHROPIC_API_KEY: "key-value",
    });
  });

  it("marks the scrubbed names", () => {
    expect(isScrubbedVariable("CLAUDE_CODE_SOMETHING_NEW")).toBe(true);
    expect(isScrubbedVariable("CLAUDE_CODE_USE_VERTEX")).toBe(false);
    expect(isScrubbedVariable("GIT_WORK_TREE")).toBe(true);
    expect(isScrubbedVariable("CODEX_API_KEY")).toBe(false);
  });
});

describe("effectivePath", () => {
  it("puts extra entries first and drops duplicates and empty entries", () => {
    expect(effectivePath("/usr/bin::/bin:/opt/tools/bin", ["/opt/tools/bin", "/tmp/bun/bin"])).toBe(
      "/opt/tools/bin:/tmp/bun/bin:/usr/bin:/bin",
    );
    expect(effectivePath(undefined, [])).toBe("");
  });
});

describe("resolveExecutable", () => {
  const root = mkdtempSync(path.join(tmpdir(), "paseo-entire-exec-"));
  const bin = path.join(root, "bin");
  mkdirSync(path.join(bin, "dir-not-program"), { recursive: true });
  mkdirSync(path.join(root, "scripts"));
  for (const [file, mode] of [
    [path.join(bin, "entire"), 0o755],
    [path.join(bin, "not-executable"), 0o644],
    [path.join(root, "scripts", "review-gate"), 0o755],
  ] as const) {
    writeFileSync(file, "#!/bin/sh\n");
    chmodSync(file, mode);
  }
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("searches PATH for bare names", async () => {
    const options = { pathValue: `/nonexistent:${bin}`, cwd: root };
    expect(await resolveExecutable("entire", options)).toBe(path.join(bin, "entire"));
    expect(await resolveExecutable("not-executable", options)).toBeNull();
    expect(await resolveExecutable("dir-not-program", options)).toBeNull();
    expect(await resolveExecutable("missing", options)).toBeNull();
  });

  it("resolves relative PATH entries against the checkout, not the daemon's directory", async () => {
    expect(await resolveExecutable("entire", { pathValue: "bin", cwd: root })).toBe(path.join(bin, "entire"));
    expect(await resolveExecutable("entire", { pathValue: "bin", cwd: "/" })).toBeNull();
  });

  it("resolves paths with a slash against the checkout", async () => {
    expect(await resolveExecutable("scripts/review-gate", { pathValue: "", cwd: root })).toBe(
      path.join(root, "scripts", "review-gate"),
    );
    expect(await resolveExecutable(path.join(bin, "entire"), { pathValue: "", cwd: "/" })).toBe(
      path.join(bin, "entire"),
    );
  });
});
