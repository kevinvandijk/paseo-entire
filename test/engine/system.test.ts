import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareCheckouts, porcelainEntries, snapshotCheckout } from "../../server/engine/checkout";
import { runCommand } from "../../server/engine/command";
import { GateStatusCache, runStatusCommand } from "../../server/engine/gate";
import { isProcessAlive, launchReview, stopProcessTree } from "../../server/engine/launcher";
import { createProcessCwdReader, parseLsofCwd } from "../../server/engine/process-cwd";
import { ProcessTree, inspectReviewTree, listProcesses } from "../../server/engine/processes";
import { gitEnvironment } from "../../server/git";

// These tests run real processes (node, git, ps), never through a shell.

const NODE = process.execPath;
const env = { PATH: process.env.PATH ?? "/usr/bin:/bin" };

function node(script: string): string[] {
  return [NODE, "-e", script];
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

describe("runCommand", () => {
  it("captures output and exit codes without a shell", async () => {
    const result = await runCommand(node('console.log("out $HOME"); console.error("err"); process.exit(3)'), {
      cwd: "/",
      env,
      timeoutMs: 10_000,
    });
    expect(result).toMatchObject({ exitCode: 3, stdout: "out $HOME\n", stderr: "err\n", timedOut: false, aborted: false });
  });

  it("caps output", async () => {
    const result = await runCommand(node('process.stdout.write("x".repeat(5000))'), {
      cwd: "/",
      env,
      timeoutMs: 10_000,
      maxOutputBytes: 100,
    });
    expect(result.stdout).toHaveLength(100);
    expect(result.truncated).toBe(true);
  });

  it("times out and aborts", async () => {
    const timedOut = await runCommand(node("setInterval(() => {}, 1000)"), { cwd: "/", env, timeoutMs: 200 });
    expect(timedOut).toMatchObject({ timedOut: true, exitCode: null });
    const controller = new AbortController();
    const pending = runCommand(node("setInterval(() => {}, 1000)"), { cwd: "/", env, timeoutMs: 10_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect(await pending).toMatchObject({ aborted: true, exitCode: null });
  });

  it("reports programs that do not start", async () => {
    const result = await runCommand(["/nonexistent/program"], { cwd: "/", env, timeoutMs: 1_000 });
    expect(result.startError).toMatch(/ENOENT/);
  });
});

describe("status command", () => {
  const now = () => new Date(Date.UTC(2026, 0, 2));
  const options = { cwd: "/", env, now };

  it("reads JSON even from a failing exit", async () => {
    const failing = await runStatusCommand(runCommand, node('console.log(JSON.stringify({outcome:"fail"})); process.exit(1)'), options);
    expect(failing).toEqual({
      aborted: false,
      gate: { state: "ok", checkedAt: "2026-01-02T00:00:00.000Z", json: { outcome: "fail" }, exitCode: 1 },
    });
  });

  it("tells not-JSON, failure and timeout apart", async () => {
    expect((await runStatusCommand(runCommand, node('console.log("all good")'), options)).gate).toMatchObject({
      state: "not-json",
      exitCode: 0,
      output: "all good",
    });
    expect((await runStatusCommand(runCommand, node('console.error("broken"); process.exit(2)'), options)).gate).toMatchObject({
      state: "failed",
      exitCode: 2,
      output: "broken",
    });
    expect((await runStatusCommand(runCommand, ["/nonexistent/status"], options)).gate.state).toBe("failed");
    expect(
      (await runStatusCommand(runCommand, node("setInterval(() => {}, 1000)"), { ...options, timeoutMs: 200 })).gate.state,
    ).toBe("timeout");
  });

  it("does not cache a stopped status command", async () => {
    const cache = new GateStatusCache(runCommand, now);
    const controller = new AbortController();
    const slow = cache.get("/", node("setInterval(() => {}, 1000)"), { cwd: "/", env, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    expect((await slow).aborted).toBe(true);
    const script = node('console.log("{}")');
    const first = await cache.get("/", script, { cwd: "/", env });
    expect(first.gate.state).toBe("ok");
    expect(await cache.get("/", script, { cwd: "/", env })).toBe(first);
  });
});

describe("launchReview and stopProcessTree", () => {
  it("captures output through files and reports the exit", async () => {
    const launch = await launchReview({
      argv: node('console.log("line one"); console.log("line two"); console.error("Note: x"); process.stdout.write("partial")'),
      cwd: "/",
      env,
    });
    expect(await launch.exited).toEqual({ exitCode: 0, signal: null });
    expect(await launch.readOutput()).toEqual({ stdout: ["line one", "line two"], stderr: ["Note: x"] });
    expect(await launch.readOutput(true)).toEqual({ stdout: ["partial"], stderr: [] });
    await launch.dispose();
  });

  it("reports a program that does not start", async () => {
    const launch = await launchReview({ argv: ["/nonexistent/entire", "review"], cwd: "/", env });
    expect((await launch.exited).startError).toMatch(/ENOENT/);
    await launch.dispose();
  });

  it("ends a process tree, children included", async () => {
    const childScript = "setInterval(() => {}, 1000)";
    const launch = await launchReview({
      argv: node(
        `const { spawn } = require("node:child_process"); const child = spawn(${JSON.stringify(NODE)}, ["-e", ${JSON.stringify(childScript)}], { stdio: "ignore", detached: true }); console.log(child.pid); setInterval(() => {}, 1000);`,
      ),
      cwd: "/",
      env,
    });
    const rootPid = launch.pid as number;
    let childPid = 0;
    await waitFor(async () => {
      const { stdout } = await launch.readOutput();
      if (stdout[0]) childPid = Number(stdout[0]);
      return childPid > 0;
    });
    // The child started its own process group, so only the tree walk reaches it.
    const tree = new ProcessTree(await listProcesses(runCommand, Date.now()));
    expect(inspectReviewTree(tree, rootPid).pids).toContain(childPid);
    await stopProcessTree({
      rootPid,
      treePids: async () => inspectReviewTree(new ProcessTree(await listProcesses(runCommand, Date.now())), rootPid).pids,
      signal: (pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch {
          // Gone.
        }
      },
      isAlive: isProcessAlive,
      graceMs: 2_000,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    expect((await launch.exited).signal).toBe("SIGTERM");
    await waitFor(() => !isProcessAlive(childPid));
    await launch.dispose();
  });
});

describe("process working directories", () => {
  it("parses lsof field output", () => {
    expect(parseLsofCwd("p123\nfcwd\nn/tmp/example-repo\np456\nfcwd\nn/tmp/other dir\n")).toEqual(
      new Map([
        [123, "/tmp/example-repo"],
        [456, "/tmp/other dir"],
      ]),
    );
  });

  it("reads the working directory of a real process", async () => {
    const directory = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-entire-cwd-")));
    const launch = await launchReview({ argv: node("setInterval(() => {}, 1000)"), cwd: directory, env });
    try {
      const cwds = await createProcessCwdReader(runCommand)([launch.pid as number, 999_999]);
      expect(cwds.get(launch.pid as number)).toBe(directory);
      expect(cwds.has(999_999)).toBe(false);
    } finally {
      process.kill(launch.pid as number, "SIGKILL");
      await launch.exited;
      await launch.dispose();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("checkout snapshots", () => {
  let repo: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=example@example.com", "-c", "commit.gpgsign=false", ...args], {
      cwd: repo,
      env: gitEnvironment(),
      stdio: "pipe",
    });

  beforeAll(() => {
    repo = realpathSync(mkdtempSync(path.join(tmpdir(), "paseo-entire-checkout-")));
    git("init", "--quiet");
    writeFileSync(path.join(repo, "a.ts"), "one\n");
    writeFileSync(path.join(repo, "b.ts"), "two\n");
    git("add", ".");
    git("commit", "--quiet", "-m", "Initial commit");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("parses porcelain records with renames", () => {
    expect(porcelainEntries(" M a.ts\0R  new.ts\0old.ts\0?? c.ts\0")).toEqual([
      { status: " M", path: "a.ts" },
      { status: "R ", path: "new.ts" },
      { status: "??", path: "c.ts" },
    ]);
  });

  it("sees edits to files that were already modified, new files and commits, but not .entire/", async () => {
    writeFileSync(path.join(repo, "a.ts"), "one changed\n");
    const before = await snapshotCheckout(runCommand, repo);
    expect(compareCheckouts(before, await snapshotCheckout(runCommand, repo))).toBeNull();

    writeFileSync(path.join(repo, "a.ts"), "one changed again\n");
    writeFileSync(path.join(repo, "c.ts"), "new\n");
    execFileSync("mkdir", ["-p", path.join(repo, ".entire", "metadata")]);
    writeFileSync(path.join(repo, ".entire", "metadata", "transcript.jsonl"), "{}\n");
    const after = await snapshotCheckout(runCommand, repo);
    expect(compareCheckouts(before, after)).toEqual({ changedPaths: ["a.ts", "c.ts"] });

    git("add", "c.ts");
    git("commit", "--quiet", "-m", "Add c");
    const committed = compareCheckouts(before, await snapshotCheckout(runCommand, repo));
    expect(committed?.headBefore).toBe(before.head);
    expect(committed?.headAfter).not.toBe(before.head);
    expect(readFileSync(path.join(repo, "b.ts"), "utf8")).toBe("two\n");
  });
});
