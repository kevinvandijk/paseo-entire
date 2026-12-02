import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHandlers } from "../server/handlers";
import { MAX_FAULTS_BYTES, TEST_FAULTS_VARIABLE, testFault } from "../server/test-faults";

// Counts the opens the hook makes, to check that it reads a file again only when it changed.
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, openSync: vi.fn(actual.openSync) };
});

const { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } = fs;

let home: string;
let file: string;
let env: NodeJS.ProcessEnv;
const saved = { faults: process.env[TEST_FAULTS_VARIABLE], home: process.env.PASEO_HOME };

const GATE_FAILS = { "gate.status": { fail: { code: "internal", message: "the daemon could not read the gate status" } } };
const GATE_FAILURE = { delayMs: 0, failure: { code: "internal", message: "the daemon could not read the gate status" } };

function writeMarker(marker: Record<string, unknown> = { harness: "paseo-entire-ui-test", home }) {
  writeFileSync(path.join(home, ".paseo-entire-ui-test"), `${JSON.stringify(marker)}\n`);
}

/** Replaces the faults file the way the harness does: a new file renamed over it. */
function writeFaults(faults: unknown) {
  const temporary = path.join(home, "fake", `faults.json.${Math.random().toString(16).slice(2)}`);
  writeFileSync(temporary, typeof faults === "string" ? faults : JSON.stringify(faults));
  renameSync(temporary, file);
}

function opensOf(target: string): number {
  return vi.mocked(fs.openSync).mock.calls.filter(([opened]) => opened === target).length;
}

function mkfifo(target: string): boolean {
  return spawnSync("mkfifo", [target]).status === 0;
}

beforeEach(() => {
  // Canonical, as the harness writes its test home into the marker.
  home = realpathSync(mkdtempSync(path.join(tmpdir(), "test-faults-")));
  mkdirSync(path.join(home, "fake"));
  file = path.join(home, "fake", "faults.json");
  env = { PASEO_HOME: home, [TEST_FAULTS_VARIABLE]: file };
  writeMarker();
  vi.mocked(fs.openSync).mockClear();
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const [name, value] of [
    [TEST_FAULTS_VARIABLE, saved.faults],
    ["PASEO_HOME", saved.home],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

describe("the UI test harness's fault injection", () => {
  it("reads failures and delays per handler on a harness test home", () => {
    writeFaults({
      ...GATE_FAILS,
      "runs.detail": { fail: { code: "run_not_found" } },
      "findings.preview": { delayMs: 999_999 },
      "checks.run": { fail: { code: "not_a_code", message: "x" } },
    });
    expect(testFault("gate.status", env)).toEqual(GATE_FAILURE);
    expect(testFault("runs.detail", env)).toEqual({ delayMs: 0, failure: { code: "run_not_found", message: "Injected for the UI test." } });
    // Delays are capped; an unknown error code injects nothing.
    expect(testFault("findings.preview", env)).toEqual({ delayMs: 120_000 });
    expect(testFault("checks.run", env)).toBeUndefined();
    expect(testFault("panel.state", env)).toBeUndefined();
    expect(testFault("constructor", env)).toBeUndefined();
  });

  it("is inert without the variable, even on a harness test home with a faults file", () => {
    writeFaults(GATE_FAILS);
    expect(testFault("gate.status", { PASEO_HOME: home })).toBeUndefined();
    expect(testFault("gate.status", { PASEO_HOME: home, [TEST_FAULTS_VARIABLE]: "" })).toBeUndefined();
    expect(fs.openSync).not.toHaveBeenCalled();
  });

  it("is inert on a home without the harness's marker for itself", () => {
    writeFaults(GATE_FAILS);
    expect(testFault("gate.status", env)).toEqual(GATE_FAILURE);

    rmSync(path.join(home, ".paseo-entire-ui-test"));
    expect(testFault("gate.status", env)).toBeUndefined();
    writeMarker({ harness: "paseo-entire-ui-test", home: "/somewhere/else" });
    expect(testFault("gate.status", env)).toBeUndefined();
    writeMarker({ harness: "another-harness", home });
    expect(testFault("gate.status", env)).toBeUndefined();
    writeMarker({ harness: "paseo-entire-ui-test", home, removing: true });
    expect(testFault("gate.status", env)).toBeUndefined();
    writeFileSync(path.join(home, ".paseo-entire-ui-test"), "not json");
    expect(testFault("gate.status", env)).toBeUndefined();
    // A daemon on another home, or with none, never reads the file the variable names.
    expect(testFault("gate.status", { [TEST_FAULTS_VARIABLE]: file })).toBeUndefined();
    expect(testFault("gate.status", { PASEO_HOME: path.join(home, "fake"), [TEST_FAULTS_VARIABLE]: file })).toBeUndefined();
  });

  it("reads only the faults file of that home", () => {
    writeFaults(GATE_FAILS);
    const elsewhere = path.join(home, "faults.json");
    writeFileSync(elsewhere, JSON.stringify(GATE_FAILS));
    expect(testFault("gate.status", { ...env, [TEST_FAULTS_VARIABLE]: elsewhere })).toBeUndefined();
    expect(testFault("gate.status", { ...env, [TEST_FAULTS_VARIABLE]: `${home}/fake/../fake/faults.json` })).toBeUndefined();
    expect(testFault("gate.status", { ...env, PASEO_HOME: "relative/home" })).toBeUndefined();
    expect(opensOf(elsewhere)).toBe(0);
  });

  it("never opens a FIFO, so a FIFO cannot block the daemon", () => {
    if (!mkfifo(file)) return;
    expect(testFault("gate.status", env)).toBeUndefined();
    expect(opensOf(file)).toBe(0);
    // Nor as the marker.
    rmSync(file);
    writeFaults(GATE_FAILS);
    const marker = path.join(home, ".paseo-entire-ui-test");
    rmSync(marker);
    expect(mkfifo(marker)).toBe(true);
    vi.mocked(fs.openSync).mockClear();
    expect(testFault("gate.status", env)).toBeUndefined();
    expect(opensOf(marker)).toBe(0);
  });

  it("refuses a faults file over 64 KiB, and reads one at the limit", () => {
    const json = JSON.stringify(GATE_FAILS);
    writeFaults(json + " ".repeat(MAX_FAULTS_BYTES - json.length));
    expect(testFault("gate.status", env)).toEqual(GATE_FAILURE);
    writeFaults(json + " ".repeat(MAX_FAULTS_BYTES - json.length + 1));
    expect(testFault("gate.status", env)).toBeUndefined();
    expect(opensOf(file)).toBe(1);
  });

  it("refuses a faults file or a fake folder that is a link, and a file with other links", () => {
    const real = path.join(home, "real.json");
    writeFileSync(real, JSON.stringify(GATE_FAILS));
    symlinkSync(real, file);
    expect(testFault("gate.status", env)).toBeUndefined();
    rmSync(file);

    linkSync(real, file);
    expect(testFault("gate.status", env)).toBeUndefined();
    rmSync(file);

    const other = path.join(home, "other");
    mkdirSync(other);
    writeFileSync(path.join(other, "faults.json"), JSON.stringify(GATE_FAILS));
    rmSync(path.join(home, "fake"), { recursive: true });
    symlinkSync(other, path.join(home, "fake"));
    expect(testFault("gate.status", env)).toBeUndefined();
    expect(opensOf(file)).toBe(0);
  });

  it("injects nothing when the file is missing, unreadable or not JSON", () => {
    expect(testFault("gate.status", env)).toBeUndefined();
    writeFaults("not json");
    expect(testFault("gate.status", env)).toBeUndefined();
    if (process.getuid?.() !== 0) {
      writeFaults(GATE_FAILS);
      chmodSync(file, 0o000);
      expect(testFault("gate.status", env)).toBeUndefined();
    }
  });

  it("reads the files again only when they change", () => {
    writeFaults(GATE_FAILS);
    for (let call = 0; call < 5; call += 1) {
      expect(testFault("gate.status", env)).toEqual(GATE_FAILURE);
      expect(testFault("panel.state", env)).toBeUndefined();
    }
    expect(opensOf(file)).toBe(1);
    expect(opensOf(path.join(home, ".paseo-entire-ui-test"))).toBe(1);

    writeFaults({ "panel.state": { delayMs: 50 } });
    expect(testFault("gate.status", env)).toBeUndefined();
    expect(testFault("panel.state", env)).toEqual({ delayMs: 50 });
    expect(opensOf(file)).toBe(2);
    rmSync(file);
    expect(testFault("panel.state", env)).toBeUndefined();
  });

  it("makes a handler fail before it runs, only while the harness asks", async () => {
    let calls = 0;
    const engine = {
      runChecks: async () => {
        calls += 1;
        return { ok: true as const, checks: [], checkedAt: "2026-01-01T00:00:00.000Z" };
      },
    };
    const handlers = createHandlers({ engine: engine as never, workspaceDirectory: async () => null, resolveRepo: async () => ({}) as never });
    const context = { paseo: {} } as never;
    writeFaults({ "checks.run": { fail: { code: "internal", message: "injected" } } });

    delete process.env[TEST_FAULTS_VARIABLE];
    process.env.PASEO_HOME = home;
    expect(await handlers.runChecks({ workspaceId: "w1" }, context)).toMatchObject({ ok: true });
    expect(calls).toBe(1);

    process.env[TEST_FAULTS_VARIABLE] = file;
    expect(await handlers.runChecks({ workspaceId: "w1" }, context)).toEqual({ ok: false, error: { code: "internal", message: "injected" } });
    expect(calls).toBe(1);

    // The same variable on a daemon whose home is not a harness test home does nothing.
    process.env.PASEO_HOME = path.join(home, "fake");
    expect(await handlers.runChecks({ workspaceId: "w1" }, context)).toMatchObject({ ok: true });
    expect(calls).toBe(2);
  });
});
