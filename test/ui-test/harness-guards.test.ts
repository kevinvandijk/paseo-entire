// Guards of the UI test harness (scripts/ui-test): it must never reach a real Paseo home, the
// user's folders or processes it did not start. Everything here runs in temporary folders.
import { execFile, execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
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
import { afterEach, beforeEach, describe, expect, it } from "vitest";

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
    expect(helper("proc-state", record).stdout.trim()).toBe(`alive ${process.pid}`);
    const stale = JSON.parse(readFileSync(record, "utf8"));
    writeFileSync(record, JSON.stringify({ ...stale, lstart: "Thu Jan  1 00:00:00 1970" }));
    expect(helper("proc-state", record).stdout.trim()).toBe("gone");
    writeFileSync(record, "{ not json");
    expect(helper("proc-state", record).stdout.trim()).toBe("unknown");
    expect(helper("proc-state", path.join(root, "missing.json")).stdout.trim()).toBe("gone");
  });

  it("refuse to record a process whose start time cannot be read", () => {
    const record = path.join(root, "run", "procs", "dead.json");
    const dead = spawnSync("/usr/bin/true").pid as number;
    expect(helper("proc-write", root, record, String(dead), "test").status).not.toBe(0);
    expect(existsSync(record)).toBe(false);
  });

  it("signal only a process that is still the recorded one, checked right before", () => {
    const child = spawn("/bin/sleep", ["30"]);
    try {
      const record = path.join(root, "run", "procs", "child.json");
      expect(helper("proc-write", root, record, String(child.pid), "test").status).toBe(0);
      const kept = JSON.parse(readFileSync(record, "utf8"));
      // Same pid, another start time: not the recorded process, so no signal.
      writeFileSync(record, JSON.stringify({ ...kept, lstart: "Thu Jan  1 00:00:00 1970" }));
      expect(helper("proc-signal", record, "TERM").status).toBe(1);
      expect(child.exitCode).toBeNull();
      writeFileSync(record, JSON.stringify(kept));
      expect(helper("proc-signal", record, "TERM").stdout.trim()).toBe(`signalled ${child.pid}`);
    } finally {
      child.kill("SIGKILL");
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

  it("is running only for a live process whose start time matches the pid file", async () => {
    const testHome = testHomeWithMarker();
    const port = await freePort();
    configure(testHome, port);
    writeFileSync(path.join(testHome, "paseo.pid"), JSON.stringify({ pid: process.pid, startedAt: ownStartIso() }));
    expect(await state(testHome, port)).toBe(`running ${process.pid}`);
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
});
