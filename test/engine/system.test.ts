import { execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  createReadStream,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { lstat, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { performance } from "node:perf_hooks";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { compareCheckouts, diskFingerprint, porcelainEntries, snapshotCheckout } from "../../server/engine/checkout";
import { killCommandTree, psOutputFromFailure, runCommand } from "../../server/engine/command";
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
/** Every idle child these tests start carries this tag, so a final sweep can end any left over. */
const TAG = `paseo-entire-test-${process.pid}`;
const IDLE = `setInterval(() => {}, 1000) /* ${TAG} */`;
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
afterAll(async () => {
  process.off("unhandledRejection", onUnhandled);
  // Safety net: end any idle child a failed assertion left behind.
  const listing = await runCommand(["ps", "-A", "-ww", "-o", "pid=,args="], { cwd: "/", env, timeoutMs: 10_000 });
  for (const line of listing.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (match && (match[2] as string).includes(TAG) && Number(match[1]) !== process.pid) killQuietly(Number(match[1]));
  }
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

/** The descendant pid a `holdPipes` command printed; never 0, which would mean our own group. */
function printedPid(stdout: string): number {
  const pid = Number(stdout.trim().split("\n")[0]);
  expect(Number.isInteger(pid) && pid > 0, `expected a pid, got ${JSON.stringify(stdout)}`).toBe(true);
  return pid;
}

function killQuietly(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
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
    const timedOut = await runCommand(node(IDLE), { cwd: "/", env, timeoutMs: 200 });
    expect(timedOut).toMatchObject({ timedOut: true, exitCode: null });
    const controller = new AbortController();
    const pending = runCommand(node(IDLE), { cwd: "/", env, timeoutMs: 10_000, signal: controller.signal });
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
      `const { spawn } = require("node:child_process"); const child = spawn(${JSON.stringify(NODE)}, ["-e", ${JSON.stringify(IDLE)}], { stdio: ["ignore", "inherit", "inherit"], detached: true }); console.log(child.pid); ${exit ? "process.exit(0)" : IDLE}`,
    );

  it("settles when the command exits while a descendant holds its output, keeping its exit code", async () => {
    const started = Date.now();
    // A shell exits at once and leaves a background child holding stdout. The 600 ms timeout
    // passes during the one-second drain that follows the exit: the exit code must stay.
    const result = await runCommand(["/bin/sh", "-c", "sleep 30 & echo $!; exit 0"], { cwd: "/", env, timeoutMs: 600 });
    const descendant = Number(result.stdout.trim().split("\n")[0]);
    try {
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(result).toMatchObject({ exitCode: 0, timedOut: false, outputIncomplete: true });
      expect(isProcessAlive(printedPid(result.stdout))).toBe(true);
    } finally {
      killQuietly(descendant);
    }
  });

  it("does not start a command whose signal was already aborted", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "paseo-entire-aborted-"));
    const marker = path.join(directory, "ran");
    try {
      const controller = new AbortController();
      controller.abort();
      const result = await runCommand(node(`require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x")`), {
        cwd: "/",
        env,
        timeoutMs: 5_000,
        signal: controller.signal,
      });
      expect(result).toMatchObject({ aborted: true, exitCode: null });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(() => readFileSync(marker)).toThrow();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("ends the descendants of an aborted command", async () => {
    const controller = new AbortController();
    const pending = runCommand(holdPipes(false), { cwd: "/", env, timeoutMs: 30_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 1_500);
    const result = await pending;
    const descendant = Number(result.stdout.trim().split("\n")[0]);
    try {
      expect(result.aborted).toBe(true);
      await waitFor(() => !isProcessAlive(printedPid(result.stdout)));
    } finally {
      killQuietly(descendant);
    }
  });

  it("accepts partial ps output only from a completed lookup of missing pids", () => {
    const missing = Object.assign(new Error("exit 1"), { status: 1, signal: null, stdout: "  101 Thu Jan  1 00:00:00 2026\n" });
    expect(psOutputFromFailure(missing, true)).toBe("  101 Thu Jan  1 00:00:00 2026\n");
    expect(psOutputFromFailure(missing, false)).toBeNull();
    const timedOut = Object.assign(new Error("timeout"), { code: "ETIMEDOUT", signal: "SIGTERM", status: null, stdout: "  101 Thu" });
    expect(psOutputFromFailure(timedOut, true)).toBeNull();
    const overflow = Object.assign(new Error("maxBuffer"), { code: "ENOBUFS", status: 1, signal: null, stdout: "partial" });
    expect(psOutputFromFailure(overflow, true)).toBeNull();
  });

  it("kills its own group even when ps cannot run, without throwing", async () => {
    const launch = await launchReview({ argv: node(IDLE), cwd: "/", env });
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
    const launch = await launchReview({ argv: node(IDLE), cwd: "/", env });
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
    // Long enough for node to start and print its child's pid on a loaded machine.
    const result = await runCommand(holdPipes(false), { cwd: "/", env, timeoutMs: 3_000 });
    const descendant = Number(result.stdout.trim().split("\n")[0]);
    try {
      expect(Date.now() - started).toBeLessThan(8_000);
      expect(result.timedOut).toBe(true);
      await waitFor(() => !isProcessAlive(printedPid(result.stdout)));
    } finally {
      killQuietly(descendant);
    }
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
      (await runStatusCommand(runCommand, node(IDLE), { ...options, timeoutMs: 200 })).gate.state,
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
    // A run's own result is shared under its PATH only.
    const own = await runStatusCommand(fakeRun, argv, { cwd: "/tmp/example-repo", env: { PATH: "/opt/other/bin" }, now });
    cache.store("/tmp/example-repo", argv, { env: { PATH: "/opt/other/bin" } }, own);
    expect(await cache.get("/tmp/example-repo", argv, { cwd: "/tmp/example-repo", env: { PATH: "/opt/other/bin" } })).toBe(own);
    expect(runs).toBe(3);
    await cache.get("/tmp/example-repo", argv, { cwd: "/tmp/example-repo", env: { PATH: "/usr/local/bin" } });
    expect(runs).toBe(4);
  });


  it("never shares a cancelled result, even one whose output was also cut off", async () => {
    let calls = 0;
    const run = async () => {
      calls += 1;
      return {
        exitCode: null,
        signal: null,
        stdout: '{"outcome":"pass"}',
        stderr: "",
        timedOut: false,
        aborted: calls === 1,
        truncated: false,
        outputIncomplete: calls === 1,
      };
    };
    const cancelled = await runStatusCommand(run, ["scripts/review-gate", "status"], options);
    expect(cancelled.aborted).toBe(true);
    const cache = new GateStatusCache(run, now);
    cache.store("/", ["scripts/review-gate", "status"], { env }, cancelled);
    const fresh = await cache.get("/", ["scripts/review-gate", "status"], { cwd: "/", env });
    expect(calls).toBe(2);
    expect(fresh).toMatchObject({ aborted: false, gate: { state: "ok" } });
  });

  it("shares only completed, uncancelled results", async () => {
    const cache = new GateStatusCache(runCommand, now);
    const script = node('console.log("{}")');
    const controller = new AbortController();
    const pending = runStatusCommand(runCommand, node(IDLE), { ...options, signal: controller.signal });
    setTimeout(() => controller.abort(), 100);
    const aborted = await pending;
    expect(aborted.aborted).toBe(true);
    cache.store("/", script, { env }, aborted);
    const first = await cache.get("/", script, { cwd: "/", env });
    expect(first.gate.state).toBe("ok");
    expect(await cache.get("/", script, { cwd: "/", env })).toBe(first);
  });

  it("does not trust output that a descendant kept open", async () => {
    const script = node(
      `const { spawn } = require("node:child_process"); const child = spawn(${JSON.stringify(NODE)}, ["-e", ${JSON.stringify(IDLE)}], { stdio: ["ignore", "inherit", "inherit"], detached: true }); console.log(child.pid); console.log(JSON.stringify({ outcome: "pass" })); process.exit(0)`,
    );
    const result = await runCommand(script, { cwd: "/", env, timeoutMs: 10_000 });
    const descendant = Number(result.stdout.trim().split("\n")[0]);
    try {
      expect(result.outputIncomplete).toBe(true);
      const status = await runStatusCommand(async () => result, ["scripts/review-gate", "status"], options);
      expect(status.gate).toMatchObject({ state: "failed", output: "The status command's output did not finish." });
    } finally {
      killQuietly(descendant);
    }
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
    const childScript = IDLE;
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
      argv: node(`process.on("SIGTERM", () => {}); console.log("ready"); ${IDLE}`),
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

describe("LogTail decoding", () => {
  it("keeps a UTF-8 character that is split across two reads", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "paseo-entire-utf8-"));
    const file = path.join(directory, "stdout.log");
    try {
      writeFileSync(file, Buffer.from([0x63, 0x61, 0x66, 0xc3]));
      const tail = new LogTail(file);
      expect(await tail.read(false)).toEqual([]);
      appendFileSync(file, Buffer.from([0xa9, 0x0a]));
      expect(await tail.read(false)).toEqual(["café"]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe("sweepRunDirectories", () => {
  it("keeps an old directory whose review is still running", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "paseo-entire-sweep-owner-"));
    try {
      const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000);
      const make = (name: string, pid: number) => {
        const directory = path.join(root, `${RUN_DIRECTORY_PREFIX}${name}`);
        mkdirSync(directory);
        writeFileSync(path.join(directory, "stdout.log"), "Reviewing main vs abc\n");
        writeFileSync(path.join(directory, "owner.json"), JSON.stringify({ pid, launchedAtMs: 1_000 }));
        for (const target of [directory, path.join(directory, "stdout.log"), path.join(directory, "owner.json")]) {
          utimesSync(target, twoDaysAgo, twoDaysAgo);
        }
        return directory;
      };
      const running = make("running", 111);
      const gone = make("gone", 222);
      const removed = await sweepRunDirectories({ root, isOwnerRunning: async (pid) => pid === 111 });
      expect(removed).toEqual([gone]);
      expect(readFileSync(path.join(running, "stdout.log"), "utf8")).toContain("Reviewing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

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
  it("drops a cut-off last lsof field instead of reading a shorter path", () => {
    expect(parseLsofCwd("p1\nfcwd\nn/tmp/checkout-lo")).toEqual(new Map());
    expect(parseLsofCwd("p1\nfcwd\nn/tmp/a\np2\nfcwd\nn/tmp/b")).toEqual(new Map([[1, "/tmp/a"]]));
  });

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
    const launch = await launchReview({ argv: node(IDLE), cwd: directory, env });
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

  it("cannot tell whether HEAD moved when only one snapshot could read it", () => {
    const state = (head: string | null) => ({ head, entries: new Map<string, string>(), incomplete: false });
    expect(compareCheckouts(state("a".repeat(40)), state(null))).toEqual({ changedPaths: [], incomplete: true });
    expect(compareCheckouts(state(null), state("a".repeat(40)))).toEqual({ changedPaths: [], incomplete: true });
    // No commits in either snapshot, or the same HEAD in both: nothing changed.
    expect(compareCheckouts(state(null), state(null))).toBeNull();
    expect(compareCheckouts(state("a".repeat(40)), state("a".repeat(40)))).toBeNull();
    expect(compareCheckouts(state("a".repeat(40)), state("b".repeat(40)))).toMatchObject({
      headBefore: "a".repeat(40),
      headAfter: "b".repeat(40),
    });
  });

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

  it("keeps detecting edits when another path cannot be hashed by content", async () => {
    symlinkSync(path.join(repo, "nowhere"), path.join(repo, "dangling"));
    writeFileSync(path.join(repo, "a.ts"), "edit one\n");
    const before = await snapshotCheckout(runCommand, repo);
    writeFileSync(path.join(repo, "a.ts"), "edit two\n");
    const after = await snapshotCheckout(runCommand, repo);
    expect(compareCheckouts(before, after)).toEqual({ changedPaths: ["a.ts"] });
    rmSync(path.join(repo, "dangling"));
  });

  it("fingerprints a symlink by its target, not the file it points to", async () => {
    writeFileSync(path.join(repo, "target-one.txt"), "same\n");
    writeFileSync(path.join(repo, "target-two.txt"), "same\n");
    symlinkSync("target-one.txt", path.join(repo, "link"));
    const before = await snapshotCheckout(runCommand, repo);
    rmSync(path.join(repo, "link"));
    symlinkSync("target-two.txt", path.join(repo, "link"));
    const after = await snapshotCheckout(runCommand, repo);
    expect(compareCheckouts(before, after)?.changedPaths).toEqual(["link"]);
  });

  it("sees a change to staged content even when the status and working file stay the same", async () => {
    writeFileSync(path.join(repo, "b.ts"), "staged one\n");
    git("add", "b.ts");
    writeFileSync(path.join(repo, "b.ts"), "working copy\n");
    const before = await snapshotCheckout(runCommand, repo);
    writeFileSync(path.join(repo, "b.ts"), "staged two\n");
    git("add", "b.ts");
    writeFileSync(path.join(repo, "b.ts"), "working copy\n");
    const after = await snapshotCheckout(runCommand, repo);
    expect(compareCheckouts(before, after)?.changedPaths).toEqual(["b.ts"]);
  });

  it("never reports a capped snapshot as unchanged", async () => {
    // Its own changed paths, so it does not depend on what earlier tests left behind.
    writeFileSync(path.join(repo, "capped-one.txt"), "1\n");
    writeFileSync(path.join(repo, "capped-two.txt"), "2\n");
    try {
      const before = await snapshotCheckout(runCommand, repo, { maxEntries: 1 });
      expect(before.incomplete).toBe(true);
      const after = await snapshotCheckout(runCommand, repo, { maxEntries: 1 });
      expect(compareCheckouts(before, after)).toEqual({ changedPaths: [], incomplete: true });
    } finally {
      rmSync(path.join(repo, "capped-one.txt"));
      rmSync(path.join(repo, "capped-two.txt"));
    }
  });

  it("stops reading content when its byte budget runs out, and says so", async () => {
    writeFileSync(path.join(repo, "budget.txt"), "x".repeat(4096));
    try {
      const limited = await snapshotCheckout(runCommand, repo, { maxBytes: 100 });
      expect(limited.incomplete).toBe(true);
      expect(limited.entries?.get("budget.txt")?.endsWith("\0?")).toBe(true);
      // Compared with a full snapshot, the path is uncertain, not reported as changed.
      const full = await snapshotCheckout(runCommand, repo);
      expect(compareCheckouts(limited, full)?.changedPaths ?? []).not.toContain("budget.txt");
      expect(compareCheckouts(limited, full)?.incomplete).toBe(true);
    } finally {
      rmSync(path.join(repo, "budget.txt"));
    }
  });

  /** File system calls whose `lstat` waits `lstatMs` (or forever), counting stream reads. */
  function slowFs(lstatMs: number | null) {
    const counts = { lstat: 0, streams: 0 };
    const fs = {
      lstat: (async (file: string) => {
        counts.lstat += 1;
        if (lstatMs === null) return new Promise(() => {});
        await new Promise((resolve) => setTimeout(resolve, lstatMs));
        return lstat(file);
      }) as unknown as typeof lstat,
      readlink: (file: string) => readlink(file),
      createReadStream: ((...args: Parameters<typeof createReadStream>) => {
        counts.streams += 1;
        return createReadStream(...args);
      }) as typeof createReadStream,
    };
    return { fs, counts };
  }

  it("ends a pending lstat when stopped, without hashing afterwards", async () => {
    writeFileSync(path.join(repo, "probe.txt"), "probe\n");
    try {
      const { fs, counts } = slowFs(500);
      const controller = new AbortController();
      let settledAt: number | undefined;
      // No deadline: only the abort can end the pending lstat early.
      const pending = diskFingerprint(
        path.join(repo, "probe.txt"),
        { deadline: Number.POSITIVE_INFINITY, bytesLeft: Number.POSITIVE_INFINITY, signal: controller.signal },
        fs,
      ).then((fingerprint) => {
        settledAt = Date.now();
        return fingerprint;
      });
      await waitFor(() => counts.lstat > 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(settledAt).toBeUndefined();
      const abortedAt = Date.now();
      controller.abort();
      expect(await pending).toBe("?");
      expect(settledAt as number).toBeGreaterThanOrEqual(abortedAt);
      expect((settledAt as number) - abortedAt).toBeLessThan(200);
      // After the lstat would have finished, nothing was hashed.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(counts.streams).toBe(0);
    } finally {
      rmSync(path.join(repo, "probe.txt"));
    }
  });

  it("ends a pending lstat at the deadline, without hashing afterwards", async () => {
    writeFileSync(path.join(repo, "probe.txt"), "probe\n");
    try {
      const { fs, counts } = slowFs(500);
      const started = Date.now();
      const fingerprint = await diskFingerprint(
        path.join(repo, "probe.txt"),
        { deadline: performance.now() + 15, bytesLeft: Number.POSITIVE_INFINITY },
        fs,
      );
      expect(fingerprint).toBe("?");
      expect(Date.now() - started).toBeLessThan(300);
      // After the lstat would have finished, nothing was hashed.
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(counts.streams).toBe(0);
    } finally {
      rmSync(path.join(repo, "probe.txt"));
    }
  });

  it("reports a snapshot stopped during a file check as interrupted and incomplete", async () => {
    writeFileSync(path.join(repo, "probe-one.txt"), "1\n");
    writeFileSync(path.join(repo, "probe-two.txt"), "2\n");
    try {
      const { fs, counts } = slowFs(null);
      const controller = new AbortController();
      const pending = snapshotCheckout(runCommand, repo, { signal: controller.signal, fs });
      // Wait until the snapshot reached the file checks, then stop it there.
      await waitFor(() => counts.lstat > 0);
      controller.abort();
      const snapshot = await pending;
      expect(snapshot).toMatchObject({ incomplete: true, interrupted: true });
      expect([...(snapshot.entries?.values() ?? [])].every((value) => value.endsWith("\0?"))).toBe(true);
      expect(counts.lstat).toBe(1);
      expect(counts.streams).toBe(0);
    } finally {
      rmSync(path.join(repo, "probe-one.txt"));
      rmSync(path.join(repo, "probe-two.txt"));
    }
  });

  it("ends early when stopped or out of time", async () => {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    expect(await snapshotCheckout(runCommand, repo, { signal: controller.signal })).toEqual({
      head: null,
      entries: null,
      incomplete: true,
      interrupted: true,
    });
    expect((await snapshotCheckout(runCommand, repo, { timeMs: 0 })).incomplete).toBe(true);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});
