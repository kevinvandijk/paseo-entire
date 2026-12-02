import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createHandlers } from "../server/handlers";
import { TEST_FAULTS_VARIABLE, testFault } from "../server/test-faults";

let dir: string;
let file: string;
const saved = process.env[TEST_FAULTS_VARIABLE];

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "test-faults-"));
  file = path.join(dir, "faults.json");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  if (saved === undefined) delete process.env[TEST_FAULTS_VARIABLE];
  else process.env[TEST_FAULTS_VARIABLE] = saved;
});

describe("the UI test harness's fault injection", () => {
  it("is inert without the harness's variable, even with a faults file present", () => {
    writeFileSync(file, JSON.stringify({ "gate.status": { fail: { code: "internal", message: "x" } } }));
    expect(testFault("gate.status", {})).toBeUndefined();
    expect(testFault("gate.status", { [TEST_FAULTS_VARIABLE]: "" })).toBeUndefined();
  });

  it("reads failures and delays per handler from the named file", () => {
    const env = { [TEST_FAULTS_VARIABLE]: file };
    writeFileSync(
      file,
      JSON.stringify({
        "gate.status": { fail: { code: "internal", message: "the daemon could not read the gate status" } },
        "runs.detail": { fail: { code: "run_not_found" } },
        "findings.preview": { delayMs: 999_999 },
        "checks.run": { fail: { code: "not_a_code", message: "x" } },
      }),
    );
    expect(testFault("gate.status", env)).toEqual({ delayMs: 0, failure: { code: "internal", message: "the daemon could not read the gate status" } });
    expect(testFault("runs.detail", env)).toEqual({ delayMs: 0, failure: { code: "run_not_found", message: "Injected for the UI test." } });
    // Delays are capped; an unknown error code injects nothing.
    expect(testFault("findings.preview", env)).toEqual({ delayMs: 120_000 });
    expect(testFault("checks.run", env)).toBeUndefined();
    expect(testFault("panel.state", env)).toBeUndefined();
  });

  it("injects nothing when the file is missing or not JSON", () => {
    expect(testFault("gate.status", { [TEST_FAULTS_VARIABLE]: path.join(dir, "missing.json") })).toBeUndefined();
    writeFileSync(file, "not json");
    expect(testFault("gate.status", { [TEST_FAULTS_VARIABLE]: file })).toBeUndefined();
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

    delete process.env[TEST_FAULTS_VARIABLE];
    expect(await handlers.runChecks({ workspaceId: "w1" }, context)).toMatchObject({ ok: true });
    expect(calls).toBe(1);

    writeFileSync(file, JSON.stringify({ "checks.run": { fail: { code: "internal", message: "injected" } } }));
    process.env[TEST_FAULTS_VARIABLE] = file;
    expect(await handlers.runChecks({ workspaceId: "w1" }, context)).toEqual({ ok: false, error: { code: "internal", message: "injected" } });
    expect(calls).toBe(1);
  });
});
