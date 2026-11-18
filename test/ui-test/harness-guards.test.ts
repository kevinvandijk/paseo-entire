// Guards of the UI test harness (scripts/ui-test): it must never reach a real Paseo home, the
// user's folders or processes it did not start. Everything here runs in temporary folders.
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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
  it("treat a process as owned only while its recorded start time matches", () => {
    const record = path.join(root, "run", "procs", "self.json");
    expect(helper("proc-write", record, String(process.pid), "test").status).toBe(0);
    expect(helper("proc-alive", record).stdout.trim()).toBe(String(process.pid));
    const stale = JSON.parse(readFileSync(record, "utf8"));
    writeFileSync(record, JSON.stringify({ ...stale, lstart: "Thu Jan  1 00:00:00 1970" }));
    expect(helper("proc-alive", record).status).not.toBe(0);
  });
});

describe("the fakes", () => {
  function installFakes(testHome: string) {
    expect(helper("marker-write", testHome).status).toBe(0);
    for (const dir of ["bin", "agents", "lib"]) mkdirSync(path.join(testHome, "fake", dir), { recursive: true });
    copyFileSync(path.join(HARNESS, "fake", "harness.cjs"), path.join(testHome, "fake", "lib", "harness.cjs"));
    copyFileSync(path.join(HARNESS, "fake", "entire.cjs"), path.join(testHome, "fake", "bin", "entire"));
    copyFileSync(path.join(HARNESS, "fake", "review-gate.cjs"), path.join(testHome, "fake", "bin", "review-gate"));
  }

  function gitRepo(dir: string) {
    mkdirSync(dir, { recursive: true });
    const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
    execFileSync("git", ["init", "-q", "--template=", dir], { env });
    execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "x"], { env });
  }

  function run(file: string, args: string[], cwd: string) {
    return spawnSync(process.execPath, [file, ...args], {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", HOME: root, FAKE_REVIEW_MODE: "success" },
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
});
