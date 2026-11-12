import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareCheckouts, porcelainEntries, snapshotCheckout } from "../../server/engine/checkout";
import { killCommandTree, runCommand } from "../../server/engine/command";
import { GateStatusCache, runStatusCommand } from "../../server/engine/gate";
import {
  LogTail,
  MAX_BACKLOG_BYTES,
  RUN_DIRECTORY_PREFIX,
  isProcessAlive,
  launchReview,
  stopProcessTree,
  sweepRunDirectories,
} from "../../server/engine/launcher";
import { createProcessCwdReader, parseLsofCwd } from "../../server/engine/process-cwd";
import { ProcessTree, createProcessStartReader, inspectReviewTree, listProcesses } from "../../server/engine/processes";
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

// Any unhandled rejection during these tests is a failure (cleanup must never reject).
const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});
afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
  expect(unhandled).toEqual([]);
});

const processStart = createProcessStartReader(runCommand);

describe("process start times", () => {
  it("do not depend on the daemon's or the system's time zone", async () => {
    const zone = process.env.TZ;
    process.env.TZ = "America/New_York";
    try {
      const self = new ProcessTree(await listProcesses(runCommand)).get(process.pid);
      const expected = Date.now() - process.uptime() * 1000;
      expect(Math.abs((self?.startedAtMs ?? 0) - expected)).toBeLessThan(2_000);
      expect(await processStart(process.pid)).toBe(self?.startedAtMs);
      expect(await processStart(99_998)).toBeNull();
    } finally {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    }
  });
});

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

  // A descendant in its own process group that inherits stdout keeps the pipe open.
  const holdPipes = (exit: boolean) =>
    node(
      `const { spawn } = require("node:child_process"); const child = spawn(${JSON.stringify(NODE)}, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "inherit", "inherit"], detached: true }); console.log(child.pid); ${exit ? "process.exit(0)" : "setInterval(() => {}, 1000)"}`,
    );

  it("settles when the command exits while a descendant holds its output", async () => {
    const started = Date.now();
    const result = await runCommand(holdPipes(true), { cwd: "/", env, timeoutMs: 30_000 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.exitCode).toBe(0);
    const descendant = Number(result.stdout.trim());
    expect(isProcessAlive(descendant)).toBe(true);
    process.kill(descendant, "SIGKILL");
  });

  it("kills its own group even when ps cannot run, without throwing", async () => {
    const launch = await launchReview({ argv: node("setInterval(() => {}, 1000)"), cwd: "/", env });
    const pid = launch.pid as number;
    expect(() =>
      killCommandTree(pid, {
        ps: () => {
          throw Object.assign(new Error("spawn ps EPERM"), { code: "EPERM" });
        },
      }),
    ).not.toThrow();
    expect((await launch.exited).signal).toBe("SIGKILL");
    await launch.dispose();
  });

  it("keeps cleanup within its time budget and reports what it could not check", async () => {
    const launch = await launchReview({ argv: node("setInterval(() => {}, 1000)"), cwd: "/", env });
    const pid = launch.pid as number;
    let clock = 0;
    const calls: string[][] = [];
    // A slow ps: each call needs 600 ms; like execFileSync it gives up at its timeout.
    const ps = (args: string[], timeoutMs: number) => {
      calls.push(args);
      if (timeoutMs < 600) {
        clock += timeoutMs;
        return null;
      }
      clock += 600;
      if (args[0] === "-A") {
        const rows = [1, 2, 3, 4].map((index) => `${50_000 + index} ${pid} ${50_000 + index} Thu Jan  1 00:00:0${index} 2026`);
        return `${pid} 1 ${pid} Thu Jan  1 00:00:00 2026\n${rows.join("\n")}\n`;
      }
      return "";
    };
    const started = Date.now();
    const result = killCommandTree(pid, { ps, budgetMs: 1_000, now: () => clock });
    expect(Date.now() - started).toBeLessThan(1_000);
    // One listing, one batched check at most; here the budget ran out before the check.
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(result).toEqual({ unconfirmed: [50_001, 50_002, 50_003, 50_004], listed: true });
    expect((await launch.exited).signal).toBe("SIGKILL");
    await launch.dispose();
  });

  it("bounds a timeout and ends the descendants it started", async () => {
    const started = Date.now();
    const result = await runCommand(holdPipes(false), { cwd: "/", env, timeoutMs: 500 });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result.timedOut).toBe(true);
    const descendant = Number(result.stdout.trim());
    await waitFor(() => !isProcessAlive(descendant));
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

  it("keys cached status results by the effective PATH as well as the command", async () => {
    let runs = 0;
    const fakeRun: Parameters<typeof runStatusCommand>[0] = async () => {
      runs += 1;
      return { exitCode: 0, signal: null, stdout: "{}", stderr: "", timedOut: false, aborted: false, truncated: false };
    };
    const cache = new GateStatusCache(fakeRun, now);
    const argv = ["scripts/review-gate", "status"];
    await cache.get("/tmp/example-repo", argv, { cwd: "/tmp/example-repo", env: { PATH: "/usr/bin" } });
    await cache.get("/tmp/example-repo", argv, { cwd: "/tmp/example-repo", env: { PATH: "/usr/bin" } });
    expect(runs).toBe(1);
    // Extra PATH entries changed in the settings: the old result must not come back.
    await cache.get("/tmp/example-repo", argv, { cwd: "/tmp/example-repo", env: { PATH: "/opt/tools/bin:/usr/bin" } });
    expect(runs).toBe(2);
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
    const tree = new ProcessTree(await listProcesses(runCommand));
    const observed = inspectReviewTree(tree, rootPid);
    expect(observed.pids).toContain(childPid);
    const result = await stopProcessTree({
      rootPid,
      ownsRoot: () => !launch.hasExited(),
      known: () => observed.identities,
      processStart,
      signal: (pid, signal) => {
        try {
          process.kill(pid, signal);
        } catch {
          // Gone.
        }
      },
      graceMs: 2_000,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    expect(result).toEqual({ survivors: [], unconfirmed: [], discoveryFailed: false });
    expect((await launch.exited).signal).toBe("SIGTERM");
    expect(isProcessAlive(childPid)).toBe(false);
    await launch.dispose();
  });

  it("escalates to SIGKILL for a process that ignores SIGTERM, and never signals a reused pid", async () => {
    const launch = await launchReview({
      argv: node('process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000)'),
      cwd: "/",
      env,
    });
    await waitFor(async () => (await launch.readOutput()).stdout.includes("ready"));
    const rootPid = launch.pid as number;
    const live = new ProcessTree(await listProcesses(runCommand)).get(rootPid);
    const signals: [number, string][] = [];
    const result = await stopProcessTree({
      rootPid,
      ownsRoot: () => !launch.hasExited(),
      // A stale identity: this pid "started" at another time, so it must not be signalled.
      known: () => [
        { pid: rootPid, startedAtMs: live?.startedAtMs as number },
        { pid: process.pid, startedAtMs: 0 },
      ],
      processStart,
      signal: (pid, signal) => {
        signals.push([pid, signal]);
        try {
          process.kill(pid, signal);
        } catch {
          // Gone.
        }
      },
      graceMs: 500,
      pollMs: 100,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    expect(result).toEqual({ survivors: [], unconfirmed: [], discoveryFailed: false });
    expect((await launch.exited).signal).toBe("SIGKILL");
    expect(signals.some(([pid]) => pid === process.pid)).toBe(false);
    expect(signals.map(([, signal]) => signal)).toContain("SIGKILL");
    await launch.dispose();
  });
});

describe("LogTail", () => {
  it("keeps reading past any size and finds the summary at the end", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "paseo-entire-tail-"));
    const file = path.join(directory, "stdout.log");
    try {
      writeFileSync(file, "Reviewing main vs abc: 1 commit\n");
      const tail = new LogTail(file);
      expect(await tail.read(false)).toEqual(["Reviewing main vs abc: 1 commit"]);
      const chunk = `${"x".repeat(1023)}\n`.repeat(1024);
      for (let index = 0; index < MAX_BACKLOG_BYTES / chunk.length + 2; index += 1) appendFileSync(file, chunk);
      appendFileSync(file, "Review complete.\n  entire review --findings '20260102T030405'\n");
      const lines = await tail.read(true);
      expect(lines.slice(-2)).toEqual(["Review complete.", "  entire review --findings '20260102T030405'"]);
      expect(lines.every((line) => line.length <= 64 * 1024)).toBe(true);

      appendFileSync(file, `${"y".repeat(100 * 1024)}`);
      const long = await tail.read(false);
      expect(long[0]?.length).toBe(64 * 1024);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("sweepRunDirectories", () => {
  it("removes only run directories that have not changed for a day", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-entire-sweep-"));
    try {
      const old = path.join(root, `${RUN_DIRECTORY_PREFIX}old`);
      const fresh = path.join(root, `${RUN_DIRECTORY_PREFIX}fresh`);
      const other = path.join(root, "someone-else");
      for (const directory of [old, fresh, other]) {
        mkdirSync(directory);
        writeFileSync(path.join(directory, "stdout.log"), "x");
      }
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
      for (const target of [old, path.join(old, "stdout.log"), other, path.join(other, "stdout.log")]) {
        utimesSync(target, twoDaysAgo, twoDaysAgo);
      }
      expect(await sweepRunDirectories({ root })).toEqual([old]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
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
  // Fixture commands ignore the developer's global and system git config (hooks, signing); the
  // snapshot under test still uses the production environment.
  const git = (...args: string[]) =>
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
        ...args,
      ],
      {
        cwd: repo,
        env: { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
        stdio: "pipe",
      },
    );

  it("builds fixtures despite a hostile global git config", () => {
    const hooks = path.join(repo, "..", `${path.basename(repo)}-hooks`);
    mkdirSync(hooks, { recursive: true });
    writeFileSync(path.join(hooks, "pre-commit"), "#!/bin/sh\nexit 1\n");
    chmodSync(path.join(hooks, "pre-commit"), 0o755);
    const globalConfig = path.join(hooks, "gitconfig");
    writeFileSync(globalConfig, `[core]\n\thooksPath = ${hooks}\n[commit]\n\tgpgsign = true\n`);
    const previous = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = globalConfig;
    try {
      writeFileSync(path.join(repo, "hostile.ts"), "x\n");
      expect(() => git("add", "hostile.ts")).not.toThrow();
      expect(() => git("commit", "--quiet", "-m", "Hostile config")).not.toThrow();
    } finally {
      if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = previous;
      rmSync(hooks, { recursive: true, force: true });
    }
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
