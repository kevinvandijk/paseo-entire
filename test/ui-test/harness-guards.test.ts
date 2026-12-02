// Guards of the UI test harness (scripts/ui-test): it must never reach a real Paseo home, the
// user's folders or processes it did not start. Everything here runs in temporary folders.
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// These tests run the harness's shell scripts, each starting many short node and git processes:
// more than the default 5 s on a busy machine.
vi.setConfig({ testTimeout: 60_000 });

const HARNESS = path.resolve(__dirname, "../../scripts/ui-test");
const HELPER = path.join(HARNESS, "helper.cjs");

let root: string;
let home: string;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "ui-test-guards-")));
  home = path.join(root, "home");
  mkdirSync(path.join(home, ".paseo"), { recursive: true });
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function helper(...args: string[]) {
  return spawnSync(process.execPath, [HELPER, ...args], { encoding: "utf8" });
}

/** The helper, asynchronously: needed when a server in this process must answer its probe. */
function helperAsync(...args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(process.execPath, [HELPER, ...args], { encoding: "utf8" }, (error, stdout, stderr) =>
      resolve({ status: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr }),
    );
    child.stdin?.end();
  });
}

/** A process's start time as ps prints it (UTC), in milliseconds. */
function psStartMs(pid: number): number {
  const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
  }).trim();
  return Date.parse(`${start} UTC`);
}

/** A free loopback port (released again, so a test can listen on it). */
async function freeLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/** Code for a node process that answers /api/status with `serverId` on 127.0.0.1:<port>, then prints "ready". */
function listenerCode(port: number, serverId: string) {
  return `require("node:http").createServer((q, r) => r.end(JSON.stringify({ serverId: ${JSON.stringify(serverId)} }))).listen(${port}, "127.0.0.1", () => console.log("ready"));`;
}

/** Waits for a child process to print "ready". */
function ready(child: ReturnType<typeof spawn>): Promise<void> {
  return new Promise((resolve, reject) => {
    child.stdout?.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("ready")) resolve();
    });
    child.once("exit", () => reject(new Error("the process exited before it was ready")));
  });
}

/** A process started through a shell that exits at once, so init reaps it (not this test). */
function detachedSleep(): number {
  return Number(spawnSync("/bin/sh", ["-c", "sleep 60 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Whether a detached process is still alive a moment later (time for init to reap a killed one). */
async function stillAlive(pid: number): Promise<boolean> {
  await new Promise((resolve) => setTimeout(resolve, 300));
  return alive(pid);
}

function kill(pid: number) {
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Sources common.sh with a temporary HOME and a stub `paseo`, then prints the test home. */
function common(env: Record<string, string>) {
  const bin = path.join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(path.join(bin, "paseo"), "#!/bin/sh\nexit 0\n");
  chmodSync(path.join(bin, "paseo"), 0o755);
  return spawnSync("/bin/bash", ["-c", `source "${HARNESS}/common.sh" && echo "$TEST_HOME"`], {
    encoding: "utf8",
    env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, ...env },
  });
}

describe("the test home guard", () => {
  it("accepts the default test home", () => {
    const result = common({});
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe(path.join(home, ".paseo-test"));
  });

  it("refuses the regular Paseo home under any spelling, its ancestors and the home folder", () => {
    symlinkSync(path.join(home, ".paseo"), path.join(root, "alias"));
    for (const candidate of [
      path.join(home, ".paseo"),
      `${home}/./.paseo`,
      `${home}/x/../.paseo`,
      path.join(root, "alias"),
      path.join(home, ".paseo", "test"),
      home,
      root,
      "/",
    ]) {
      const result = common({ PASEO_TEST_HOME: candidate });
      expect(result.status, candidate).not.toBe(0);
      expect(result.stderr, candidate).toMatch(/refusing/);
    }
  });

  it("refuses port 6767 and plugin ids that could escape a folder", () => {
    expect(common({ PASEO_TEST_PORT: "6767" }).stderr).toMatch(/refusing port 6767/);
    expect(common({ PASEO_TEST_PORT: "67a" }).status).not.toBe(0);
    expect(common({ PASEO_TEST_PLUGIN_ID: "../../.paseo/x" }).stderr).toMatch(/PASEO_TEST_PLUGIN_ID/);
  });

  it("claims only a new or empty folder, and recognizes only its own marker", () => {
    const unrelated = path.join(root, "unrelated");
    mkdirSync(unrelated);
    writeFileSync(path.join(unrelated, "notes.txt"), "keep me");
    expect(helper("marker-write", unrelated).status).not.toBe(0);
    expect(readFileSync(path.join(unrelated, "notes.txt"), "utf8")).toBe("keep me");
    expect(helper("marker-check", unrelated).status).not.toBe(0);

    const fresh = path.join(root, "fresh");
    expect(helper("marker-write", fresh).status).toBe(0);
    expect(helper("marker-check", fresh).status).toBe(0);
    expect(helper("marker-write", fresh).status).toBe(0);

    // A marker copied into another folder names its original folder, so it does not count.
    const copy = path.join(root, "copy");
    mkdirSync(copy);
    copyFileSync(path.join(fresh, ".paseo-entire-ui-test"), path.join(copy, ".paseo-entire-ui-test"));
    expect(helper("marker-check", copy).status).not.toBe(0);
  });

  it("checks containment canonically", () => {
    mkdirSync(path.join(root, "base", "inner"), { recursive: true });
    expect(helper("inside", path.join(root, "base", "inner", "file"), path.join(root, "base")).status).toBe(0);
    expect(helper("inside", path.join(root, "base", "..", "outside"), path.join(root, "base")).status).not.toBe(0);
    expect(helper("listen", path.join(root, "missing.json")).status).not.toBe(0);
    writeFileSync(path.join(root, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6871" } }));
    expect(helper("listen", path.join(root, "config.json")).stdout.trim()).toBe("127.0.0.1:6871");
    expect(helper("identity", "6767", root).stderr).toMatch(/refusing port 6767/);
  });
});

describe("process records", () => {
  it("are alive only while the recorded start time matches, gone after, and unknown when unreadable", () => {
    const record = path.join(root, "run", "procs", "self.json");
    expect(helper("proc-write", root, record, String(process.pid), "test").status).toBe(0);
    expect(helper("proc-state", root, record).stdout.trim()).toBe(`alive ${process.pid}`);
    const stale = JSON.parse(readFileSync(record, "utf8"));
    writeFileSync(record, JSON.stringify({ ...stale, lstart: "Thu Jan  1 00:00:00 1970" }));
    expect(helper("proc-state", root, record).stdout.trim()).toBe("gone");
    writeFileSync(record, "{ not json");
    expect(helper("proc-state", root, record).stdout.trim()).toBe("unknown");
    expect(helper("proc-state", root, path.join(root, "missing.json")).stdout.trim()).toBe("gone");
  });

  it("refuse to record a process whose start time cannot be read", () => {
    const record = path.join(root, "run", "procs", "dead.json");
    const dead = spawnSync("/usr/bin/true").pid as number;
    expect(helper("proc-write", root, record, String(dead), "test").status).not.toBe(0);
    expect(existsSync(record)).toBe(false);
  });

  it("signal only a process that is still the recorded one, checked right before", async () => {
    const pid = detachedSleep();
    try {
      const record = path.join(root, "run", "procs", "child.json");
      expect(helper("proc-write", root, record, String(pid), "test").status).toBe(0);
      const kept = JSON.parse(readFileSync(record, "utf8"));
      // Same pid, another start time: not the recorded process, so no signal.
      writeFileSync(record, JSON.stringify({ ...kept, lstart: "Thu Jan  1 00:00:00 1970" }));
      expect(helper("proc-signal", root, record, "TERM").status).toBe(1);
      expect(await stillAlive(pid)).toBe(true);
      writeFileSync(record, JSON.stringify(kept));
      expect(helper("proc-signal", root, record, "TERM").stdout.trim()).toBe(`signalled ${pid}`);
      expect(await stillAlive(pid)).toBe(false);
    } finally {
      kill(pid);
    }
  });

});

describe("checked file operations", () => {
  it("refuse to delete or write through a symlinked folder, and leave its target alone", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const outside = path.join(root, "outside");
    mkdirSync(path.join(outside, "paseo-entire-ui-test"), { recursive: true });
    writeFileSync(path.join(outside, "paseo-entire-ui-test", "repos.json"), "keep me");
    symlinkSync(outside, path.join(testHome, "plugin-settings"));

    const removal = helper("remove-inside", testHome, path.join(testHome, "plugin-settings", "paseo-entire-ui-test", "repos.json"));
    expect(removal.status).not.toBe(0);
    expect(removal.stderr).toMatch(/symlink/);
    expect(readFileSync(path.join(outside, "paseo-entire-ui-test", "repos.json"), "utf8")).toBe("keep me");
    expect(helper("safe-write", testHome, path.join(testHome, "plugin-settings", "new.txt"), "x").status).not.toBe(0);
    expect(existsSync(path.join(outside, "new.txt"))).toBe(false);
    expect(helper("safe-write", testHome, path.join(testHome, "..", "escape.txt"), "x").status).not.toBe(0);

    // An ordinary file under the test home is fine.
    expect(helper("safe-write", testHome, path.join(testHome, "run", "ok.txt"), "x").status).toBe(0);
    expect(helper("remove-inside", testHome, path.join(testHome, "run", "ok.txt")).status).toBe(0);
    expect(existsSync(path.join(testHome, "run", "ok.txt"))).toBe(false);
  });
});

describe("remove.sh and real mode", () => {
  it("refuse removal while a process record cannot be checked", async () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    // A configured, verifiably stopped daemon, so the record is what stops the removal.
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
    mkdirSync(path.join(testHome, "run", "procs"), { recursive: true });
    writeFileSync(path.join(testHome, "run", "procs", "123.json"), "{ unreadable");
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "paseo"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "paseo"), 0o755);
    const result = spawnSync("/bin/bash", [path.join(HARNESS, "remove.sh"), "--yes"], {
      encoding: "utf8",
      env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome, PASEO_TEST_PORT: String(port) },
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cannot check the processes recorded/);
    expect(existsSync(path.join(testHome, ".paseo-entire-ui-test"))).toBe(true);
  });

  it("keep the daemon's HOME isolated in real-agents mode and hand the real one on only through the wrapper", () => {
    const result = common({});
    expect(result.status).toBe(0);
    const testHome = result.stdout.trim();
    const env = spawnSync("/bin/bash", ["-c", `source "${HARNESS}/common.sh" && clean_env real /usr/bin/env`], {
      encoding: "utf8",
      env: { PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home },
    });
    const vars = Object.fromEntries(env.stdout.trim().split("\n").map((line) => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
    expect(vars.HOME).toBe(path.join(testHome, "home"));
    expect(vars.PATH?.split(":")[0]).toBe(path.join(testHome, "real", "bin"));
    expect(vars.CLAUDE_CONFIG_DIR).toBe(path.join(home, ".claude"));
    expect(vars.GIT_CONFIG_GLOBAL).toBe("/dev/null");
  });
});

describe("the fakes", () => {
  function installFakes(testHome: string) {
    expect(helper("marker-write", testHome).status).toBe(0);
    for (const dir of ["bin", "agents", "lib"]) mkdirSync(path.join(testHome, "fake", dir), { recursive: true });
    copyFileSync(path.join(HARNESS, "fake", "harness.cjs"), path.join(testHome, "fake", "lib", "harness.cjs"));
    copyFileSync(path.join(HARNESS, "fake", "entire.cjs"), path.join(testHome, "fake", "bin", "entire"));
    copyFileSync(path.join(HARNESS, "fake", "review-gate.cjs"), path.join(testHome, "fake", "bin", "review-gate"));
    copyFileSync(path.join(HARNESS, "fake", "agent.cjs"), path.join(testHome, "fake", "agents", "claude"));
  }

  /** A scratch repository, with git as isolated as the harness's own fixture_git. */
  function gitRepo(dir: string) {
    mkdirSync(dir, { recursive: true });
    // Nothing from the test runner's environment (GIT_DIR, GIT_WORK_TREE, injected config).
    const env = { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    const git = ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"];
    execFileSync("git", [...git, "init", "-q", "--template=", dir], { env });
    execFileSync("git", ["-C", dir, ...git, "commit", "-q", "--allow-empty", "-m", "x"], { env });
  }

  function run(file: string, args: string[], cwd: string, extra: Record<string, string> = {}) {
    return spawnSync(process.execPath, [file, ...args], {
      cwd,
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: root, FAKE_REVIEW_MODE: "success", ...extra },
      timeout: 20_000,
    });
  }

  it("refuse to run from a folder without the harness's marker", () => {
    const loose = path.join(root, "loose");
    for (const dir of ["bin", "lib"]) mkdirSync(path.join(loose, "fake", dir), { recursive: true });
    copyFileSync(path.join(HARNESS, "fake", "harness.cjs"), path.join(loose, "fake", "lib", "harness.cjs"));
    copyFileSync(path.join(HARNESS, "fake", "entire.cjs"), path.join(loose, "fake", "bin", "entire"));
    const result = run(path.join(loose, "fake", "bin", "entire"), ["version"], root);
    expect(result.status).toBe(3);
    expect(result.stderr).toMatch(/not a UI test home/);
  });

  it("refuse to review or gate a checkout outside the fixtures folder, without writing to it", () => {
    const testHome = path.join(root, "test-home");
    installFakes(testHome);
    const outside = path.join(root, "someone-else");
    gitRepo(outside);
    const review = run(path.join(testHome, "fake", "bin", "entire"), ["review"], outside);
    expect(review.status).toBe(3);
    expect(review.stderr).toMatch(/not a scratch checkout/);
    const gate = run(path.join(testHome, "fake", "bin", "review-gate"), ["run"], outside);
    expect(gate.status).toBe(3);
    expect(existsSync(path.join(outside, ".git", "entire-review"))).toBe(false);
    expect(existsSync(path.join(outside, ".git", "review-gate"))).toBe(false);
  });

  it("answer read-only commands in a verified test home", () => {
    const testHome = path.join(root, "test-home");
    installFakes(testHome);
    const result = run(path.join(testHome, "fake", "bin", "entire"), ["version"], root);
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/Entire CLI 0\.13\.2/);
  });

  it("refuse to write a transcript or a process record through a symlinked folder", () => {
    const testHome = path.join(root, "test-home");
    installFakes(testHome);
    const checkout = path.join(testHome, "fixtures", "acme-api");
    gitRepo(checkout);
    const outside = path.join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const claudeHome = path.join(testHome, "fake", "claude-home");
    mkdirSync(claudeHome, { recursive: true });
    symlinkSync(outside, path.join(claudeHome, "projects"));
    const agent = path.join(testHome, "fake", "agents", "claude");
    const env = { CLAUDE_CONFIG_DIR: claudeHome, CODEX_HOME: path.join(testHome, "fake", "codex-home"), FAKE_AGENT_MS: "800" };

    const transcript = run(agent, ["-p", "--model", "m"], checkout, env);
    expect(transcript.status).toBe(3);
    expect(transcript.stderr).toMatch(/symlink/);
    expect(readdirSync(outside)).toEqual([]);

    rmSync(path.join(claudeHome, "projects"));
    rmSync(path.join(testHome, "run", "procs"), { recursive: true, force: true });
    mkdirSync(path.join(testHome, "run"), { recursive: true });
    symlinkSync(outside, path.join(testHome, "run", "procs"));
    const registration = run(agent, ["-p", "--model", "m"], checkout, env);
    expect(registration.status).toBe(3);
    expect(readdirSync(outside)).toEqual([]);
  });

  describe("the review gate", () => {
    function gateHome() {
      const testHome = path.join(root, "test-home");
      installFakes(testHome);
      const checkout = path.join(testHome, "fixtures", "acme-api");
      gitRepo(checkout);
      const gate = (command: string) => run(path.join(testHome, "fake", "bin", "review-gate"), [command], checkout);
      return { testHome, checkout, gate, lock: path.join(checkout, ".git", "review-gate", "lock") };
    }

    it("reports no result before the first round", () => {
      const { gate } = gateHome();
      const status = JSON.parse(gate("status").stdout);
      expect(status).toMatchObject({ state: "no rounds yet", rounds: 0, open_findings: 0, checks: { review: "not run" } });
    });

    it("refuses a second round while one runs, keeping its marker", () => {
      const { testHome, gate, lock } = gateHome();
      // A round held by a live process (this test).
      expect(helper("proc-write", testHome, lock, String(process.pid), "review-gate round").status).toBe(0);
      const held = readFileSync(lock, "utf8");
      const second = gate("run");
      expect(second.status).toBe(1);
      expect(second.stderr).toMatch(/already running/);
      expect(readFileSync(lock, "utf8")).toBe(held);
    });

    it("ends a round whose fake Entire cannot start as failed, with its marker cleared", () => {
      const { testHome, gate, lock } = gateHome();
      rmSync(path.join(testHome, "fake", "bin", "entire"));
      const result = gate("run");
      expect(result.status).not.toBe(0);
      expect(existsSync(lock)).toBe(false);
      expect(JSON.parse(gate("status").stdout)).toMatchObject({ state: "blocked", rounds: 1, open_findings: 1 });
    });
  });
});

describe("the test daemon's state", () => {
  function testHomeWithMarker() {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    return testHome;
  }

  /** The listener the harness writes into a test home's config. */
  function configure(testHome: string, port: number) {
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
  }

  /** This process's start time in the pid file's ISO form. */
  function ownStartIso(): string {
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], {
      encoding: "utf8",
      env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
    }).trim();
    return new Date(Date.parse(`${start} UTC`)).toISOString();
  }

  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  /** A server in this process answering every request with `handler`; returns its port. */
  async function answering(handler: Parameters<typeof createServer>[1]): Promise<{ port: number; close(): Promise<unknown> }> {
    const server = createServer(handler);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return {
      port: (server.address() as AddressInfo).port,
      close: () => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      },
    };
  }

  /** Asynchronous, so a test server in this process can answer the helper's probe. */
  function state(testHome: string, port: number | string): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile(process.execPath, [HELPER, "daemon-state", testHome, String(port)], { encoding: "utf8" }, (error, stdout) =>
        error ? reject(error) : resolve(stdout.trim()),
      );
    });
  }

  /** A pid file naming a process that is gone. */
  function stalePidFile(testHome: string) {
    const dead = spawnSync("/usr/bin/true").pid as number;
    writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: dead, startedAt: new Date().toISOString() }));
  }

  it("is running only for a live process whose start time matches the pid file, proven by its listener", async () => {
    const testHome = testHomeWithMarker();
    const port = await freePort();
    configure(testHome, port);
    writeFileSync(path.join(testHome, "server-id"), "srv_test");
    writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: ownStartIso() }));
    // Alive and started in time, but nothing proves it is the test daemon: unknown, never running.
    expect(await state(testHome, port)).toMatch(new RegExp(`^unknown process ${process.pid} .*is alive, but nothing listens`));
    // A child of that process listens on the test port and answers with the test home's server id.
    const listener = spawn(process.execPath, ["-e", listenerCode(port, "srv_test")], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await ready(listener);
      expect(await state(testHome, port)).toBe(`running ${process.pid}`);
    } finally {
      listener.kill("SIGKILL");
    }
  });

  it("is stopped only for a refused connection on the configured port, or an answer from another server", async () => {
    const testHome = testHomeWithMarker();
    const port = await freePort();
    configure(testHome, port);
    // A fresh test home: no pid file, no server id, and nothing listening.
    expect(await state(testHome, port)).toBe("stopped");
    stalePidFile(testHome);
    writeFileSync(path.join(testHome, "server-id"), "srv_test\n");
    expect(await state(testHome, port)).toBe("stopped");

    const other = await answering((_request, response) => response.end(JSON.stringify({ serverId: "srv_someone_else" })));
    try {
      configure(testHome, other.port);
      expect(await state(testHome, other.port)).toBe("stopped");
    } finally {
      await other.close();
    }
  });

  it("is unknown when the pid file or the process cannot be checked", async () => {
    const testHome = testHomeWithMarker();
    const port = await freePort();
    configure(testHome, port);
    const pidFile = path.join(testHome, "paseo.pid");
    writeFileSync(pidFile, "{ not json");
    expect(await state(testHome, port)).toMatch(/^unknown .*not valid JSON/);
    writeFileSync(pidFile, JSON.stringify({ pid: "1234", startedAt: new Date().toISOString() }));
    expect(await state(testHome, port)).toMatch(/^unknown .*no valid pid/);
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt: "not a time" }));
    expect(await state(testHome, port)).toMatch(/^unknown cannot compare the start time/);
  });

  it("is unknown when the configured listener cannot be verified", async () => {
    const testHome = testHomeWithMarker();
    const port = await freePort();
    stalePidFile(testHome);
    // No config: the listener to check is not known.
    expect(await state(testHome, port)).toMatch(/^unknown cannot read the listen address/);
    // Configured for one port, asked about another: a refused probe there proves nothing.
    configure(testHome, port);
    const requested = port === 65535 ? port - 1 : port + 1;
    expect(await state(testHome, requested)).toMatch(new RegExp(`^unknown the test home is configured for 127\\.0\\.0\\.1:${port}, but port ${requested}`));
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ daemon: { listen: "0.0.0.0:6871" } }));
    expect(await state(testHome, 6871)).toMatch(/^unknown .*does not name a 127\.0\.0\.1 listener/);
  });

  it("is unknown for an answer it cannot verify: this daemon, malformed JSON, no server id, a stalled body, no server-id file", async () => {
    const testHome = testHomeWithMarker();
    stalePidFile(testHome);
    writeFileSync(path.join(testHome, "server-id"), "srv_test\n");
    const cases: [Parameters<typeof createServer>[1], RegExp][] = [
      [(_request, response) => response.end(JSON.stringify({ serverId: "srv_test" })), /answers as this test daemon/],
      [(_request, response) => response.end("{ not json"), /not JSON/],
      [(_request, response) => response.end(JSON.stringify({ status: "server_info" })), /without a server id/],
      // Headers and part of the body, then nothing: the probe's time limit ends it.
      [(_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"serverId":');
      }, /cannot check .*TimeoutError/],
    ];
    for (const [handler, expected] of cases) {
      const server = await answering(handler);
      try {
        configure(testHome, server.port);
        expect(await state(testHome, server.port)).toMatch(new RegExp(`^unknown .*${expected.source}`));
      } finally {
        await server.close();
      }
    }

    // Without a server id of its own, the test home cannot tell any answer apart from its daemon.
    rmSync(path.join(testHome, "server-id"));
    const server = await answering((_request, response) => response.end(JSON.stringify({ serverId: "srv_someone_else" })));
    try {
      configure(testHome, server.port);
      expect(await state(testHome, server.port)).toMatch(/^unknown .*no server id to compare/);
    } finally {
      await server.close();
    }
  }, 20_000);

  it("makes stop.sh and remove.sh refuse, and keep the test home, while the daemon's state is unknown", () => {
    const testHome = testHomeWithMarker();
    writeFileSync(path.join(testHome, "paseo.pid"), "{ unreadable");
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "paseo"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "paseo"), 0o755);
    const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome };
    for (const script of ["stop.sh", "remove.sh"]) {
      const result = spawnSync("/bin/bash", [path.join(HARNESS, script), ...(script === "remove.sh" ? ["--yes"] : [])], { encoding: "utf8", env });
      expect(result.status, script).not.toBe(0);
      expect(result.stderr, script).toMatch(/cannot verify whether the test daemon is running: .*paseo\.pid is not valid JSON/);
      expect(result.stderr, script).toMatch(/paseo daemon status --home/);
      expect(existsSync(path.join(testHome, ".paseo-entire-ui-test")), script).toBe(true);
    }
  });
});

describe("ps answers", () => {
  const harness = createRequire(import.meta.url)("../../scripts/ui-test/fake/harness.cjs") as {
    processStart(pid: number, run: () => unknown): { state: string; start?: string };
    normalizePort(value: string): number | undefined;
  };
  const ps = (result: object) => harness.processStart(123, () => result);

  it("count as gone only for a clean no-such-process, and as unknown for errors, stderr or other exits", () => {
    expect(ps({ status: 1, stdout: "", stderr: "" })).toEqual({ state: "gone" });
    expect(ps({ status: 0, stdout: "Wed Nov 18 03:16:05 2026\n", stderr: "" })).toEqual({ state: "alive", start: "Wed Nov 18 03:16:05 2026" });
    expect(ps({ status: 1, stdout: "", stderr: "ps: kvm_open: Operation not permitted\n" })).toEqual({ state: "unknown" });
    expect(ps({ status: 0, stdout: "Wed Nov 18 03:16:05 2026", stderr: "warning\n" })).toEqual({ state: "unknown" });
    expect(ps({ status: 2, stdout: "", stderr: "" })).toEqual({ state: "unknown" });
    expect(ps({ status: null, signal: "SIGKILL", stdout: "", stderr: "" })).toEqual({ state: "unknown" });
    expect(ps({ error: Object.assign(new Error("spawnSync /bin/ps ETIMEDOUT"), { code: "ETIMEDOUT" }) })).toEqual({ state: "unknown" });
  });

  it("normalize ports before any check, so 06767 is 6767", () => {
    expect(harness.normalizePort("06767")).toBe(6767);
    expect(harness.normalizePort("0006871")).toBe(6871);
    expect(harness.normalizePort("6871x")).toBeUndefined();
    expect(harness.normalizePort("70000")).toBeUndefined();
    expect(helper("identity", "06767", root).stderr).toMatch(/refusing port 06767/);
    expect(common({ PASEO_TEST_PORT: "06767" }).stderr).toMatch(/refusing port 6767/);
    const accepted = spawnSync("/bin/bash", ["-c", `source "${HARNESS}/common.sh" && echo "$TEST_PORT"`], {
      encoding: "utf8",
      env: { PATH: `${path.join(root, "bin")}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_PORT: "0006871" },
    });
    expect(accepted.stdout.trim()).toBe("6871");
  });
});

describe("safety checks in a sourced && context", () => {
  /** A test home ready for start.sh, a stub paseo that logs its calls, and the environment. */
  async function startable() {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    await new Promise((resolve) => server.close(resolve));
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const log = path.join(root, "paseo-calls.log");
    writeFileSync(path.join(bin, "paseo"), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`);
    chmodSync(path.join(bin, "paseo"), 0o755);
    const outside = path.join(root, "outside");
    mkdirSync(outside, { recursive: true });
    const env = {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PASEO_TEST_HOME: testHome,
      PASEO_TEST_PORT: String(port),
    };
    return { testHome, env, log, outside };
  }

  /** The fake tools start.sh requires in fake mode (stubs: start.sh only checks they are there). */
  function installFakeTools(testHome: string) {
    for (const tool of ["bin/entire", "bin/review-gate", "agents/claude", "agents/codex", "lib/harness.cjs"]) {
      mkdirSync(path.dirname(path.join(testHome, "fake", tool)), { recursive: true });
      writeFileSync(path.join(testHome, "fake", tool), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(testHome, "fake", tool), 0o755);
    }
  }

  /** Sources the script inside `&&`, where bash ignores `set -e`. */
  function sourced(script: string, env: Record<string, string>) {
    return spawnSync("/bin/bash", ["-c", `source "${path.join(HARNESS, script)}" && echo "continued after ${script}"`], {
      encoding: "utf8",
      env,
      cwd: root,
    });
  }

  const daemonStarted = (log: string) => existsSync(log) && readFileSync(log, "utf8").includes("daemon start");

  it("never starts the daemon after a refused safe-mkdir (a symlinked isolated HOME)", async () => {
    const { testHome, env, log, outside } = await startable();
    installFakeTools(testHome);
    symlinkSync(outside, path.join(testHome, "home"));
    const result = sourced("start.sh", env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/symlink/);
    expect(result.stdout).not.toMatch(/continued/);
    expect(daemonStarted(log)).toBe(false);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("never starts the daemon after a refused safe-write (a symlinked mode file)", async () => {
    const { testHome, env, log, outside } = await startable();
    installFakeTools(testHome);
    const target = path.join(outside, "agents-mode");
    writeFileSync(target, "keep me");
    symlinkSync(target, path.join(testHome, "harness-agents"));
    const result = sourced("start.sh", env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/symlink/);
    expect(daemonStarted(log)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep me");
  });

  it("never goes on to start the daemon after a refused safe-copy (a symlinked fake)", async () => {
    const { testHome, env, log, outside } = await startable();
    const target = path.join(outside, "entire");
    writeFileSync(target, "keep me");
    mkdirSync(path.join(testHome, "fake", "bin"), { recursive: true });
    symlinkSync(target, path.join(testHome, "fake", "bin", "entire"));
    const result = sourced("setup.sh", env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/cannot install the fakes safely/);
    expect(result.stdout).not.toMatch(/continued/);
    expect(daemonStarted(log)).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("keep me");
  });

  it("never starts fake mode without the fake Entire CLI, which would let PATH reach a real one", async () => {
    const { testHome, env, log } = await startable();
    installFakeTools(testHome);
    rmSync(path.join(testHome, "fake", "bin", "entire"));
    const result = sourced("start.sh", env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/fake tool .*entire is missing.*setup\.sh/);
    expect(daemonStarted(log)).toBe(false);
  });

  it("starts one at a time per test home, and frees the lock when done", async () => {
    const { testHome, env, log } = await startable();
    installFakeTools(testHome);
    // A start that is still running (this test process holds the lock).
    const lock = path.join(testHome, "run", "start.lock.json");
    expect(helper("proc-claim", testHome, lock, String(process.pid), "start.sh").stdout.trim()).toBe("claimed");
    const blocked = sourced("start.sh", env);
    expect(blocked.status).not.toBe(0);
    expect(blocked.stderr).toMatch(/another start is running/);
    expect(daemonStarted(log)).toBe(false);
    // A lock left by a start that is gone is taken over, and released when this start ends.
    const dead = spawnSync("/usr/bin/true").pid as number;
    writeFileSync(lock, JSON.stringify({ pid: dead, lstart: "Thu Jan  1 00:00:00 1970", role: "start.sh" }));
    spawnSync("/bin/bash", [path.join(HARNESS, "start.sh")], { encoding: "utf8", env, cwd: root });
    expect(daemonStarted(log)).toBe(true);
    expect(existsSync(lock)).toBe(false);
  });
});

describe("setup.sh and stop.sh", () => {
  async function freePort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  async function environment(testHome: string) {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "paseo"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "paseo"), 0o755);
    return {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PASEO_TEST_HOME: testHome,
      PASEO_TEST_PORT: String(await freePort()),
    };
  }

  const fixtureGit = (repo: string, ...args: string[]) =>
    spawnSync("git", ["-C", repo, ...args], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    });

  it("setup.sh never touches an interrupted scratch repository, and keeps a finished one", async () => {
    const testHome = path.join(root, "test-home");
    const env = await environment(testHome);
    expect(helper("marker-write", testHome).status).toBe(0);
    const repo = path.join(testHome, "fixtures", "acme-api");
    // Stopped after `git init` last time.
    mkdirSync(repo, { recursive: true });
    expect(fixtureGit(repo, "init", "-q", "--template=").status).toBe(0);
    writeFileSync(path.join(repo, "README.md"), "half written");
    const refused = spawnSync("/bin/bash", [path.join(HARNESS, "setup.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/is not a complete scratch repository from setup\.sh/);
    expect(refused.stderr).toMatch(/Setup never deletes it/);
    expect(refused.stderr).toMatch(/rm -rf .*acme-api/);
    expect(readFileSync(path.join(repo, "README.md"), "utf8")).toBe("half written");

    // Removed by hand as told: setup creates it, then keeps it as it is.
    rmSync(repo, { recursive: true, force: true });
    spawnSync("/bin/bash", [path.join(HARNESS, "setup.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
    expect(fixtureGit(repo, "rev-list", "--count", "main..feature/parser").stdout.trim()).toBe("1");
    writeFileSync(path.join(repo, "kept.txt"), "work in progress");
    spawnSync("/bin/bash", [path.join(HARNESS, "setup.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
    expect(readFileSync(path.join(repo, "kept.txt"), "utf8")).toBe("work in progress");
  });

  it("stop.sh refuses a record folder linked to another home, and signals nothing there", async () => {
    const testHome = path.join(root, "test-home");
    const env = await environment(testHome);
    expect(helper("marker-write", testHome).status).toBe(0);
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${env.PASEO_TEST_PORT}` } }));
    const other = path.join(root, "other-home");
    mkdirSync(other, { recursive: true });
    const pid = detachedSleep();
    try {
      expect(helper("proc-write", other, path.join(other, "run", "procs", "r.json"), String(pid), "entire review").status).toBe(0);
      mkdirSync(path.join(testHome, "run"), { recursive: true });
      symlinkSync(path.join(other, "run", "procs"), path.join(testHome, "run", "procs"));
      const result = spawnSync("/bin/bash", [path.join(HARNESS, "stop.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/cannot check the process recorded in .*procs/);
      expect(await stillAlive(pid)).toBe(true);
    } finally {
      kill(pid);
    }
  });

  it("stop.sh stops every recorded fake, waiting for each by its identity", async () => {
    const testHome = path.join(root, "test-home");
    const env = await environment(testHome);
    expect(helper("marker-write", testHome).status).toBe(0);
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${env.PASEO_TEST_PORT}` } }));
    // Started through a shell that exits at once, so init reaps them when they end (a child of
    // this blocked test process would stay a zombie that ps still lists).
    const detached = () => Number(spawnSync("/bin/sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], { encoding: "utf8" }).stdout.trim());
    const pids = [detached(), detached()];
    try {
      for (const pid of pids) {
        expect(helper("proc-write", testHome, path.join(testHome, "run", "procs", `${pid}.json`), String(pid), "entire review").status).toBe(0);
      }
      const result = spawnSync("/bin/bash", [path.join(HARNESS, "stop.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });
      expect(result.stderr).toBe("");
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/Stopped\./);
      expect(readdirSync(path.join(testHome, "run", "procs"))).toEqual([]);
    } finally {
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }
  });
});

describe("review round 6 guards", () => {
  it("treat a folder whose name starts with two dots as inside, so it cannot hide a protected home", () => {
    const testHome = path.join(root, "test-home");
    mkdirSync(testHome, { recursive: true });
    const custom = path.join(testHome, "..local", "paseo");
    mkdirSync(custom, { recursive: true });
    const refused = helper("guard-home", testHome, "--not-containing", path.join(root, "elsewhere"), "--not-within", custom);
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toMatch(/contains/);
    // And such a child is a valid target for the checked writes.
    expect(helper("safe-write", testHome, path.join(testHome, "..cache", "file"), "x").status).toBe(0);
    expect(readFileSync(path.join(testHome, "..cache", "file"), "utf8")).toBe("x");
    // A real ".." still escapes.
    expect(helper("safe-write", testHome, path.join(testHome, "..", "escaped"), "x").status).not.toBe(0);
    expect(existsSync(path.join(root, "escaped"))).toBe(false);
  });

  it("never write through a hard link into a file outside the test home", () => {
    const testHome = path.join(root, "test-home");
    mkdirSync(path.join(testHome, "fake"), { recursive: true });
    const outside = path.join(root, "outside-file");
    writeFileSync(outside, "keep me");
    linkSync(outside, path.join(testHome, "fake", "mode"));
    expect(helper("safe-write", testHome, path.join(testHome, "fake", "mode"), "success", "644").status).toBe(0);
    expect(readFileSync(outside, "utf8")).toBe("keep me");
    expect(readFileSync(path.join(testHome, "fake", "mode"), "utf8")).toBe("success");

    const copied = path.join(root, "outside-copy");
    writeFileSync(copied, "keep me too");
    linkSync(copied, path.join(testHome, "fake", "tool"));
    expect(helper("safe-copy", testHome, HELPER, path.join(testHome, "fake", "tool"), "755").status).toBe(0);
    expect(readFileSync(copied, "utf8")).toBe("keep me too");

    const harness = createRequire(__filename)(path.join(HARNESS, "fake", "harness.cjs"));
    const appended = path.join(root, "outside-log");
    writeFileSync(appended, "keep me as well");
    linkSync(appended, path.join(testHome, "fake", "log"));
    expect(() => harness.safeOps(testHome).append(path.join(testHome, "fake", "log"), "more")).toThrow(/other links/);
    expect(readFileSync(appended, "utf8")).toBe("keep me as well");
  });

  it("count a live daemon as running when it took its pid lock later than it started", async () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const port = await freeLoopbackPort();
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
    writeFileSync(path.join(testHome, "server-id"), "srv_test");
    const startedMs = psStartMs(process.pid);
    const listener = spawn(process.execPath, ["-e", listenerCode(port, "srv_test")], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      await ready(listener);
      const daemonState = async () => (await helperAsync("daemon-state", testHome, String(port))).stdout.trim();
      // The lock was taken a minute after the process started (a slow start-up).
      writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: new Date(startedMs + 60_000).toISOString() }));
      expect(await daemonState()).toBe(`running ${process.pid}`);
      // A process with that pid that started after the lock was taken cannot be the one that took it.
      writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: new Date(startedMs - 60_000).toISOString() }));
      expect(await daemonState()).not.toBe(`running ${process.pid}`);
    } finally {
      listener.kill("SIGKILL");
    }
  });

  it("never read or signal a record reached through a symlinked folder", async () => {
    const testHome = path.join(root, "test-home");
    const other = path.join(root, "other-home");
    mkdirSync(path.join(testHome, "run"), { recursive: true });
    mkdirSync(other, { recursive: true });
    const pid = detachedSleep();
    try {
      const otherRecord = path.join(other, "run", "procs", "reviewer.json");
      expect(helper("proc-write", other, otherRecord, String(pid), "entire review").status).toBe(0);
      symlinkSync(path.join(other, "run", "procs"), path.join(testHome, "run", "procs"));
      const viaLink = path.join(testHome, "run", "procs", "reviewer.json");
      expect(helper("proc-state", testHome, viaLink).stdout.trim()).toBe("unknown");
      expect(helper("proc-signal", testHome, viaLink, "TERM").status).toBe(2);
      expect(await stillAlive(pid)).toBe(true);
      // The scan refuses the linked folder as a whole.
      const scan = helper("proc-scan", testHome, path.join(testHome, "run", "procs"));
      expect(scan.status).toBe(2);
      expect(scan.stdout).toMatch(/^failed /);
    } finally {
      kill(pid);
    }
  });

  it.skipIf(process.getuid?.() === 0)("report a record folder that cannot be listed instead of an empty one", () => {
    const testHome = path.join(root, "test-home");
    const procs = path.join(testHome, "run", "procs");
    mkdirSync(procs, { recursive: true });
    chmodSync(procs, 0o000);
    try {
      const scan = helper("proc-scan", testHome, procs);
      expect(scan.status).toBe(2);
      expect(scan.stdout).toMatch(/^failed cannot list/);
    } finally {
      chmodSync(procs, 0o755);
    }
    expect(helper("proc-scan", testHome, path.join(testHome, "run", "missing")).status).toBe(0);
  });

  it("scan read-only unless asked to clean, and claim a record once", () => {
    const testHome = path.join(root, "test-home");
    const procs = path.join(testHome, "run", "procs");
    const gone = path.join(procs, "gone.json");
    mkdirSync(procs, { recursive: true });
    writeFileSync(gone, JSON.stringify({ pid: spawnSync("/usr/bin/true").pid, lstart: "Thu Jan  1 00:00:00 1970", role: "entire review" }));
    expect(helper("proc-scan", testHome, procs).stdout.trim()).toBe(`gone ${gone}`);
    expect(existsSync(gone)).toBe(true);
    expect(helper("proc-scan", testHome, procs, "--clean").stdout.trim()).toBe("");
    expect(existsSync(gone)).toBe(false);

    const claim = path.join(testHome, "run", "capture.json");
    expect(helper("proc-claim", testHome, claim, String(process.pid), "capture").stdout.trim()).toBe("claimed");
    expect(helper("proc-claim", testHome, claim, String(process.pid), "capture").stdout.trim()).toBe("held");
    const child = spawn("/bin/sleep", ["30"]);
    try {
      const other = helper("proc-claim", testHome, claim, String(child.pid), "capture");
      expect(other.status).not.toBe(0);
      expect(other.stderr).toMatch(/held by process/);
    } finally {
      child.kill("SIGKILL");
    }
  });

  it("compare list entries exactly, without patterns", () => {
    const has = (input: string, ...pairs: string[]) => spawnSync(process.execPath, [HELPER, "json-has", ...pairs], { input, encoding: "utf8" }).status;
    const list = JSON.stringify([{ path: "/tmp/test[1]/acme-api" }, { path: "/tmp/other" }]);
    expect(has(list, "path=/tmp/test[1]/acme-api")).toBe(0);
    expect(has(list, "path=/tmp/test1/acme-api")).toBe(1);
    expect(has(list, "path=/tmp/othe")).toBe(1);
    expect(has("not json", "path=/tmp/other")).toBe(2);
    const pick = spawnSync(process.execPath, [HELPER, "json-pick", "workspaceId", "cwd=/a"], {
      input: JSON.stringify([{ workspaceId: "w1", cwd: "/a" }, { workspaceId: "w2", cwd: "/a/b" }]),
      encoding: "utf8",
    });
    expect(pick.stdout.trim()).toBe("w1");
  });
});

describe("the daemon pid file and the stop signal", () => {
  /** A test home on a free port with a server id, as start.sh leaves it. */
  async function daemonHome() {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const port = await freeLoopbackPort();
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
    writeFileSync(path.join(testHome, "server-id"), "srv_test");
    return { testHome, port };
  }

  it("never follow a pid file that is a symlink or a hard link, and never signal through one", async () => {
    const { testHome, port } = await daemonHome();
    const victim = detachedSleep();
    try {
      // Another daemon's pid file (the regular one's, say), naming a live process.
      const elsewhere = path.join(root, "regular-home");
      mkdirSync(elsewhere, { recursive: true });
      const foreign = path.join(elsewhere, "paseo.pid");
      writeFileSync(foreign, JSON.stringify({ pid: victim, startedAt: new Date(psStartMs(victim) + 500).toISOString() }));
      symlinkSync(foreign, path.join(testHome, "paseo.pid"));
      expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/^unknown .*paseo\.pid cannot be opened safely/);
      expect(helper("pidfile-check", testHome).status).not.toBe(0);
      expect((await helperAsync("daemon-signal", testHome, String(port), "TERM")).status).toBe(2);
      expect(alive(victim)).toBe(true);

      rmSync(path.join(testHome, "paseo.pid"));
      linkSync(foreign, path.join(testHome, "paseo.pid"));
      expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/^unknown .*not a regular file with a single link/);
      expect((await helperAsync("daemon-signal", testHome, String(port), "TERM")).status).toBe(2);
      expect(alive(victim)).toBe(true);
    } finally {
      process.kill(victim, "SIGKILL");
    }
  });

  it("never take a process that started after the lock for the daemon (a reused pid)", async () => {
    const { testHome, port } = await daemonHome();
    const reused = detachedSleep();
    try {
      // The lock was stamped 1.5 s before this process started: the old 2 s slack accepted it.
      writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: reused, startedAt: new Date(psStartMs(reused) - 1_500).toISOString() }));
      expect((await helperAsync("daemon-state", testHome, String(port))).stdout.trim()).toBe("stopped");
      expect((await helperAsync("daemon-signal", testHome, String(port), "TERM")).status).toBe(1);
      expect(alive(reused)).toBe(true);
    } finally {
      process.kill(reused, "SIGKILL");
    }
  });

  it("leave a start in the lock's own second unknown unless the listener proves it", async () => {
    const { testHome, port } = await daemonHome();
    const startedMs = psStartMs(process.pid);
    writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: new Date(startedMs + 300).toISOString() }));
    expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/^unknown /);
    // A listener that is not this process's child does not prove it either.
    const stranger = spawnSync("/bin/sh", ["-c", `"${process.execPath}" -e '${listenerCode(port, "srv_test")}' >/dev/null 2>&1 & echo $!`], { encoding: "utf8" });
    const strangerPid = Number(stranger.stdout.trim());
    try {
      const answers = async () => fetch(`http://127.0.0.1:${port}/api/status`).then(() => true, () => false);
      for (let attempt = 0; attempt < 50 && !(await answers()); attempt += 1) await new Promise((resolve) => setTimeout(resolve, 100));
      expect(await answers()).toBe(true);
      expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/^unknown .*neither \d+ nor its child/);
    } finally {
      process.kill(strangerPid, "SIGKILL");
    }
  });

  it("refuse a pid file that names another listener or server", async () => {
    const { testHome, port } = await daemonHome();
    const pidFile = path.join(testHome, "paseo.pid");
    const startedAt = new Date(psStartMs(process.pid) + 500).toISOString();
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt, listen: "127.0.0.1:6767", serverId: "srv_test" }));
    expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/names the listener "127\.0\.0\.1:6767"/);
    writeFileSync(pidFile, JSON.stringify({ pid: process.pid, startedAt, listen: `127.0.0.1:${port}`, serverId: "srv_regular" }));
    expect((await helperAsync("daemon-state", testHome, String(port))).stdout).toMatch(/names server "srv_regular"/);
  });

  it("signal the verified daemon itself, a supervisor whose worker listens", async () => {
    const { testHome, port } = await daemonHome();
    const supervisorCode = `const c = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(listenerCode(port, "srv_test"))}], { stdio: ["ignore", "inherit", "ignore"] }); process.on("SIGTERM", () => { c.kill("SIGKILL"); process.exit(0); });`;
    const supervisor = spawn(process.execPath, ["-e", supervisorCode], { stdio: ["ignore", "pipe", "ignore"] });
    const exited = new Promise((resolve) => supervisor.once("exit", resolve));
    try {
      await ready(supervisor);
      const pid = supervisor.pid as number;
      writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid, startedAt: new Date(psStartMs(pid) + 500).toISOString(), listen: `127.0.0.1:${port}`, serverId: "srv_test" }));
      expect((await helperAsync("daemon-state", testHome, String(port))).stdout.trim()).toBe(`running ${pid}`);
      const signalled = await helperAsync("daemon-signal", testHome, String(port), "TERM");
      expect(signalled.stdout.trim()).toBe(`signalled ${pid}`);
      await exited;
    } finally {
      supervisor.kill("SIGKILL");
    }
  });

  it("make stop.sh refuse a linked pid file before anything runs", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const victim = detachedSleep();
    try {
      const foreign = path.join(root, "regular-paseo.pid");
      writeFileSync(foreign, JSON.stringify({ pid: victim, startedAt: new Date(psStartMs(victim) + 500).toISOString() }));
      symlinkSync(foreign, path.join(testHome, "paseo.pid"));
      const bin = path.join(root, "bin");
      mkdirSync(bin, { recursive: true });
      const log = path.join(root, "paseo-calls.log");
      writeFileSync(path.join(bin, "paseo"), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`);
      chmodSync(path.join(bin, "paseo"), 0o755);
      const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome };
      const result = spawnSync("/bin/bash", [path.join(HARNESS, "stop.sh")], { encoding: "utf8", env, timeout: 60_000 });
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/paseo\.pid: it is not a regular file of the test home/);
      expect(existsSync(log)).toBe(false);
      expect(alive(victim)).toBe(true);
    } finally {
      process.kill(victim, "SIGKILL");
    }
  });
});

describe("claims with a stale holder", () => {
  const harness = () => createRequire(__filename)(path.join(HARNESS, "fake", "harness.cjs"));

  /** A claim file holding the record of a process that is gone. */
  function staleClaim(): string {
    const file = path.join(root, "run", "start.lock.json");
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ pid: spawnSync("/usr/bin/true").pid, lstart: "Thu Jan  1 00:00:00 1970", role: "start.sh" }));
    return file;
  }

  it("never remove a claim made while another claimer was deciding the old one was stale", () => {
    const h = harness();
    const file = staleClaim();
    const other = detachedSleep();
    try {
      // A finds the stale record; before it acts, B takes the claim over.
      expect(() =>
        h.claimRecord(root, file, process.pid, "a", {
          judgedStale: () => expect(h.claimRecord(root, file, other, "b")).toBe("claimed"),
        }),
      ).toThrow(new RegExp(`held by process ${other}`));
      expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(other);
    } finally {
      process.kill(other, "SIGKILL");
    }
  });

  it("let only the claimer holding the removal guard take a stale claim over", () => {
    const h = harness();
    const file = staleClaim();
    const other = detachedSleep();
    try {
      // While A holds the guard for that stale record, B gets nowhere; A then claims.
      expect(
        h.claimRecord(root, file, process.pid, "a", {
          guarded: () => expect(() => h.claimRecord(root, file, other, "b")).toThrow(/another process is claiming/),
        }),
      ).toBe("claimed");
      expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
      expect(readdirSync(path.dirname(file)).filter((name) => name.includes(".reclaim-"))).toEqual([]);
    } finally {
      process.kill(other, "SIGKILL");
    }
  });

  it("release only a claim that is still the releaser's own", () => {
    const h = harness();
    const file = path.join(root, "run", "capture.json");
    expect(h.claimRecord(root, file, process.pid, "capture")).toBe("claimed");
    expect(helper("proc-release", root, file, "999999").stdout.trim()).toBe("kept");
    expect(existsSync(file)).toBe(true);
    expect(h.releaseRecord(root, file, process.pid)).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it("give a stale claim to exactly one of many processes racing for it", async () => {
    const file = staleClaim();
    const pids = Array.from({ length: 8 }, detachedSleep);
    try {
      const results = await Promise.all(pids.map((pid) => helperAsync("proc-claim", root, file, String(pid), "start.sh")));
      const winners = results.filter((result) => result.status === 0 && result.stdout.trim() === "claimed");
      expect(winners).toHaveLength(1);
      const holder = JSON.parse(readFileSync(file, "utf8")).pid;
      expect(pids).toContain(holder);
      expect(readdirSync(path.dirname(file)).filter((name) => name.includes(".reclaim-"))).toEqual([]);
    } finally {
      for (const pid of pids) process.kill(pid, "SIGKILL");
    }
  });
});

describe("review round 7 guards", () => {
  /** Sources common.sh with a test home and a stub paseo that runs `stub`, then runs `script`. */
  function withCommon(testHome: string, script: string, stub = "exit 0") {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "paseo"), `#!/bin/sh\n${stub}\n`);
    chmodSync(path.join(bin, "paseo"), 0o755);
    return spawnSync("/bin/bash", ["-c", `source "${HARNESS}/common.sh" && ${script}`], {
      encoding: "utf8",
      env: { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome },
      timeout: 60_000,
    });
  }

  it("never block on a FIFO where the pid file or server id should be", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: "127.0.0.1:6899" } }));
    expect(spawnSync("mkfifo", [path.join(testHome, "paseo.pid")]).status).toBe(0);
    const state = spawnSync(process.execPath, [HELPER, "daemon-state", testHome, "6899"], { encoding: "utf8", timeout: 15_000 });
    expect(state.signal).toBeNull();
    expect(state.stdout).toMatch(/^unknown .*paseo\.pid is not a regular file/);
    const check = spawnSync(process.execPath, [HELPER, "pidfile-check", testHome], { encoding: "utf8", timeout: 15_000 });
    expect(check.signal).toBeNull();
    expect(check.status).not.toBe(0);
    rmSync(path.join(testHome, "paseo.pid"));
    expect(spawnSync("mkfifo", [path.join(testHome, "server-id")]).status).toBe(0);
    const identity = spawnSync(process.execPath, [HELPER, "daemon-state", testHome, "6899"], { encoding: "utf8", timeout: 15_000 });
    expect(identity.signal).toBeNull();
    expect(identity.stdout).toMatch(/^unknown .*server-id is not a regular file/);
  });

  it("publish an exclusive claim whole or not at all, and never over an existing one", () => {
    const h = createRequire(__filename)(path.join(HARNESS, "fake", "harness.cjs"));
    const file = path.join(root, "run", "start.lock.json");
    h.safeOps(root).write(file, "first", { flag: "wx" });
    expect(() => h.safeOps(root).write(file, "second", { flag: "wx" })).toThrow(/EEXIST/);
    expect(readFileSync(file, "utf8")).toBe("first");
    expect(readdirSync(path.dirname(file))).toEqual(["start.lock.json"]);
  });

  it("treat a capture record that is a dangling symlink as unknown, not gone", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    mkdirSync(path.join(testHome, "run"), { recursive: true });
    symlinkSync(path.join(root, "nowhere.json"), path.join(testHome, "run", "capture.json"));
    expect(withCommon(testHome, "capture_state").stdout.trim()).toBe("unknown");
    rmSync(path.join(testHome, "run", "capture.json"));
    expect(withCommon(testHome, "capture_state").stdout.trim()).toBe("gone");
  });

  it("never fall back to --cwd for the mock agent when the workspace lookup fails", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const log = path.join(root, "paseo-calls.log");
    const result = withCommon(testHome, "start_example_agent", `echo "$@" >> '${log}'\ncase "$1 $2" in "workspace ls") exit 1 ;; esac\nexit 0`);
    expect(result.status).not.toBe(0);
    expect(readFileSync(log, "utf8")).not.toMatch(/agent run/);
  });

  it("status.sh shows the whole path of a record folder it cannot check", () => {
    const testHome = path.join(root, "test home");
    expect(helper("marker-write", testHome).status).toBe(0);
    mkdirSync(path.join(testHome, "run"), { recursive: true });
    mkdirSync(path.join(root, "elsewhere"), { recursive: true });
    symlinkSync(path.join(root, "elsewhere"), path.join(testHome, "run", "procs"));
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: "127.0.0.1:6899" } }));
    const result = withCommon(testHome, `PASEO_TEST_PORT=6899 bash "${HARNESS}/status.sh"`);
    expect(result.stdout).toContain(`Unchecked:   ${path.join(testHome, "run", "procs")}`);
  });

  it("remove.sh waits for a running start, and keeps the test home", () => {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    // A start that is still running holds the lock.
    expect(helper("proc-claim", testHome, path.join(testHome, "run", "start.lock.json"), String(process.pid), "start.sh").stdout.trim()).toBe("claimed");
    const result = withCommon(testHome, `bash "${HARNESS}/remove.sh" --yes`);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/a start is running/);
    expect(existsSync(path.join(testHome, ".paseo-entire-ui-test"))).toBe(true);
  });
});

describe("setup.sh and the scratch repository", () => {
  const gitEnv = { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: "/nonexistent", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (repo: string, ...args: string[]) =>
    spawnSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], {
      encoding: "utf8",
      env: gitEnv,
    });

  async function setupEnv(testHome: string) {
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(path.join(bin, "paseo"), "#!/bin/sh\nexit 0\n");
    chmodSync(path.join(bin, "paseo"), 0o755);
    return { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome, PASEO_TEST_PORT: String(await freeLoopbackPort()) };
  }
  const runSetup = (env: Record<string, string>) => spawnSync("/bin/bash", [path.join(HARNESS, "setup.sh")], { encoding: "utf8", env, cwd: root, timeout: 120_000 });

  it("creates the scratch repository again when its marker outlived it", async () => {
    const testHome = path.join(root, "test-home");
    const env = await setupEnv(testHome);
    expect(helper("marker-write", testHome).status).toBe(0);
    mkdirSync(path.join(testHome, "fixtures"), { recursive: true });
    writeFileSync(path.join(testHome, "fixtures", ".acme-api-ready"), "complete");
    runSetup(env);
    expect(git(path.join(testHome, "fixtures", "acme-api"), "rev-list", "--count", "main..feature/parser").stdout.trim()).toBe("1");
  });

  it("keeps a scratch repository it cannot recognize, with its work, and says how to recover", async () => {
    const testHome = path.join(root, "test-home");
    const env = await setupEnv(testHome);
    expect(helper("marker-write", testHome).status).toBe(0);
    const repo = path.join(testHome, "fixtures", "acme-api");
    mkdirSync(repo, { recursive: true });
    expect(git(repo, "init", "-q", "--template=", "-b", "main").status).toBe(0);
    expect(git(repo, "commit", "-q", "--allow-empty", "-m", "base").status).toBe(0);
    expect(git(repo, "switch", "-q", "-c", "feature/parser").status).toBe(0);
    expect(git(repo, "commit", "-q", "--allow-empty", "-m", "one").status).toBe(0);
    expect(git(repo, "commit", "-q", "--allow-empty", "-m", "two").status).toBe(0);
    writeFileSync(path.join(repo, "notes.txt"), "work in progress");
    const result = runSetup(env);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toMatch(/is not a complete scratch repository from setup\.sh.*Setup never deletes it/s);
    expect(readFileSync(path.join(repo, "notes.txt"), "utf8")).toBe("work in progress");
    expect(git(repo, "rev-list", "--count", "main..feature/parser").stdout.trim()).toBe("2");
  });
});

describe("stopping and removing, simplified", () => {
  async function homeOnFreePort() {
    const testHome = path.join(root, "test-home");
    expect(helper("marker-write", testHome).status).toBe(0);
    const port = await freeLoopbackPort();
    writeFileSync(path.join(testHome, "config.json"), JSON.stringify({ version: 1, daemon: { listen: `127.0.0.1:${port}` } }));
    const bin = path.join(root, "bin");
    mkdirSync(bin, { recursive: true });
    const log = path.join(root, "paseo-calls.log");
    writeFileSync(path.join(bin, "paseo"), `#!/bin/sh\necho "$@" >> '${log}'\nexit 0\n`);
    chmodSync(path.join(bin, "paseo"), 0o755);
    const env = { PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HOME: home, PASEO_TEST_HOME: testHome, PASEO_TEST_PORT: String(port) };
    return { testHome, env, log };
  }
  const run = (script: string, env: Record<string, string>, ...args: string[]) =>
    spawnSync("/bin/bash", [path.join(HARNESS, script), ...args], { encoding: "utf8", env, cwd: root, timeout: 120_000 });

  it("stop.sh sends only SIGTERM and reports a process that survives it, with how to stop it", async () => {
    const { testHome, env } = await homeOnFreePort();
    // A fake that ignores SIGTERM, started so that init reaps it.
    const stubborn = Number(
      spawnSync("/bin/sh", ["-c", `"${process.execPath}" -e 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)' >/dev/null 2>&1 & echo $!`], { encoding: "utf8" }).stdout.trim(),
    );
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(helper("proc-write", testHome, path.join(testHome, "run", "procs", `${stubborn}.json`), String(stubborn), "entire review").status).toBe(0);
      const result = run("stop.sh", env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`a fake review process (pid ${stubborn}) did not end after SIGTERM`);
      expect(result.stderr).toContain(`kill ${stubborn}`);
      expect(result.stdout).not.toMatch(/Stopped\./);
      // Never forced.
      expect(alive(stubborn)).toBe(true);
    } finally {
      kill(stubborn);
    }
  });

  it("remove.sh resumes a removal that stopped part way, and nothing starts meanwhile", async () => {
    const { testHome, env, log } = await homeOnFreePort();
    mkdirSync(path.join(testHome, "screens", "kept"), { recursive: true });
    writeFileSync(path.join(testHome, "screens", "kept", "shot.png"), "x");
    const blocked = path.join(testHome, "screens", "kept");
    const nonRoot = process.getuid?.() !== 0;
    // Make one file undeletable (as a normal user: its folder is read only).
    if (nonRoot) chmodSync(blocked, 0o555);
    try {
      const first = run("remove.sh", env, "--yes");
      if (nonRoot) {
        expect(first.status).not.toBe(0);
        expect(first.stderr).toMatch(/stays marked for removal.*remove\.sh --yes again/s);
        // Still owned, marked for removal; the start lock is still there, the rest mostly gone.
        expect(helper("marker-check", testHome, "--removing-ok").stdout.trim()).toBe("removing");
        expect(existsSync(path.join(testHome, "config.json"))).toBe(false);
        // A start refuses while the removal is unfinished, and launches nothing.
        const start = run("start.sh", env);
        expect(start.status).not.toBe(0);
        expect(start.stderr).toMatch(/no test setup yet|removal of .* has not finished/);
        expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toMatch(/daemon start/);
        chmodSync(blocked, 0o755);
        const second = run("remove.sh", env, "--yes");
        expect(second.status).toBe(0);
        expect(second.stdout).toMatch(/Finishing an earlier removal/);
      } else {
        expect(first.status).toBe(0);
      }
      expect(existsSync(testHome)).toBe(false);
    } finally {
      if (existsSync(blocked)) chmodSync(blocked, 0o755);
    }
  });

  it("start.sh refuses a home whose removal has begun, even with its config still there", async () => {
    const { testHome, env, log } = await homeOnFreePort();
    for (const tool of ["bin/entire", "bin/review-gate", "agents/claude", "agents/codex", "lib/harness.cjs"]) {
      mkdirSync(path.dirname(path.join(testHome, "fake", tool)), { recursive: true });
      writeFileSync(path.join(testHome, "fake", tool), "#!/bin/sh\nexit 0\n");
      chmodSync(path.join(testHome, "fake", tool), 0o755);
    }
    expect(helper("marker-mark-removing", testHome).status).toBe(0);
    const start = run("start.sh", env);
    expect(start.status).not.toBe(0);
    expect(start.stderr).toMatch(/a removal of .* has not finished; run scripts\/ui-test\/remove\.sh --yes/);
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").not.toMatch(/daemon start/);
    // remove.sh finishes it.
    const removal = run("remove.sh", env, "--yes");
    expect(removal.status).toBe(0);
    expect(existsSync(testHome)).toBe(false);
  });
});
