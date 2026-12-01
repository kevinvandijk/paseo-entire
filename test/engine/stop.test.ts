import { describe, expect, it } from "vitest";
import { stopProcessTree } from "../../server/engine/launcher";

/** A tiny process table: pid to start time, plus which pids share the root's group. */
function table(entries: [number, number][], group: number[]) {
  const running = new Map(entries);
  const signals: [number, string][] = [];
  return {
    running,
    signals,
    processStart: async (pid: number) => running.get(pid) ?? null,
    signal: (pid: number, signal: NodeJS.Signals) => {
      signals.push([pid, signal]);
      for (const target of pid < 0 ? group : [pid]) running.delete(target);
    },
  };
}

describe("stopProcessTree", () => {
  it("rechecks each pid right before its own signal, after the group signal", async () => {
    const system = table(
      [
        [100, 1_000],
        [101, 1_000],
      ],
      [100, 101],
    );
    let owned = true;
    const result = await stopProcessTree({
      rootPid: 100,
      ownsRoot: () => owned,
      known: () => [
        { pid: 100, startedAtMs: 1_000 },
        { pid: 101, startedAtMs: 1_000 },
      ],
      processStart: async (pid) => {
        // The group signal ended both; a new process now has pid 101, and the root was reaped.
        if (system.signals.length > 0) {
          owned = false;
          system.running.set(101, 9_000);
        }
        return system.processStart(pid);
      },
      signal: system.signal,
      graceMs: 1_000,
      pollMs: 100,
      sleep: async () => {},
    });
    expect(system.signals).toEqual([[-100, "SIGTERM"]]);
    expect(system.running.get(101)).toBe(9_000);
    expect(result).toEqual({ survivors: [], unconfirmed: [], discoveryFailed: false });
  });

  it("never signals the group once the root is no longer the engine's child", async () => {
    const system = table([[200, 2_000]], []);
    await stopProcessTree({
      rootPid: 100,
      ownsRoot: () => false,
      known: () => [
        { pid: 100, startedAtMs: 1_000 },
        { pid: 200, startedAtMs: 2_000 },
      ],
      processStart: system.processStart,
      signal: system.signal,
      graceMs: 0,
      sleep: async () => {},
    });
    expect(system.signals).toEqual([[200, "SIGTERM"]]);
  });

  it("escalates to SIGKILL and reports survivors and pids it could not check", async () => {
    const signals: [number, string][] = [];
    const result = await stopProcessTree({
      ownsRoot: () => false,
      known: () => [
        { pid: 300, startedAtMs: 3_000 },
        { pid: 301, startedAtMs: 3_000 },
      ],
      processStart: async (pid) => {
        if (pid === 301) throw new Error("ps failed");
        return 3_000;
      },
      signal: (pid, signal) => signals.push([pid, signal]),
      graceMs: 200,
      pollMs: 100,
      sleep: async () => {},
    });
    expect(signals).toEqual([
      [300, "SIGTERM"],
      [300, "SIGKILL"],
    ]);
    expect(result).toEqual({ survivors: [300], unconfirmed: [301], discoveryFailed: false });
  });

  it("picks up descendants that appeared while the root is owned", async () => {
    const system = table(
      [
        [400, 4_000],
        [401, 4_100],
      ],
      [400],
    );
    let owned = true;
    await stopProcessTree({
      rootPid: 400,
      ownsRoot: () => owned,
      known: () => [{ pid: 400, startedAtMs: 4_000 }],
      listProcesses: async () => [
        { pid: 400, ppid: 1, startedAtMs: 4_000, args: "entire review" },
        { pid: 401, ppid: 400, startedAtMs: 4_100, args: "claude -p" },
        // Not below the root: never adopted.
        { pid: 402, ppid: 1, startedAtMs: 4_200, args: "vim" },
      ],
      processStart: async (pid) => {
        if (!system.running.has(400)) owned = false;
        return system.processStart(pid);
      },
      signal: system.signal,
      graceMs: 0,
      sleep: async () => {},
    });
    expect(system.signals).toEqual([
      [-400, "SIGTERM"],
      [401, "SIGTERM"],
    ]);
  });

  it("discards a listing that finished after the root was reaped", async () => {
    // The root (500) exits while the listing runs; pid 500 is reused and the listing shows the
    // replacement with a child of its own.
    let owned = true;
    const system = table([[600, 6_000]], []);
    const result = await stopProcessTree({
      rootPid: 500,
      ownsRoot: () => owned,
      known: () => [],
      listProcesses: async () => {
        owned = false;
        return [
          { pid: 500, ppid: 1, startedAtMs: 5_500, args: "other" },
          { pid: 600, ppid: 500, startedAtMs: 6_000, args: "child of the replacement" },
        ];
      },
      processStart: system.processStart,
      signal: system.signal,
      graceMs: 0,
      sleep: async () => {},
    });
    expect(system.signals.filter(([pid]) => pid > 0)).toEqual([]);
    expect(system.running.has(600)).toBe(true);
    expect(result.survivors).toEqual([]);
    // Unobserved descendants of the real root may still run.
    expect(result.discoveryFailed).toBe(true);
  });

  it("ignores a listing whose root has another start time", async () => {
    const system = table([[701, 7_100]], []);
    let owned = true;
    const result = await stopProcessTree({
      rootPid: 700,
      rootStartedAtMs: 7_000,
      ownsRoot: () => owned,
      known: () => [],
      listProcesses: async () => [
        { pid: 700, ppid: 1, startedAtMs: 7_050, args: "someone else" },
        { pid: 701, ppid: 700, startedAtMs: 7_100, args: "its child" },
      ],
      processStart: system.processStart,
      signal: (pid, signal) => {
        system.signal(pid, signal);
        if (pid === -700) owned = false;
      },
      graceMs: 0,
      sleep: async () => {},
    });
    expect(system.signals).toEqual([[-700, "SIGTERM"]]);
    expect(result.discoveryFailed).toBe(true);
  });

  it("reports a failed listing instead of a clean stop", async () => {
    let owned = true;
    const result = await stopProcessTree({
      rootPid: 800,
      ownsRoot: () => owned,
      known: () => [],
      listProcesses: async () => {
        throw new Error("ps failed");
      },
      processStart: async () => null,
      signal: (pid) => {
        if (pid === -800) owned = false;
      },
      graceMs: 0,
      sleep: async () => {},
    });
    expect(result).toEqual({ survivors: [], unconfirmed: [], discoveryFailed: true });
  });

  it("bounds every process check by its deadline and reports what it could not check", async () => {
    const started = Date.now();
    const result = await stopProcessTree({
      ownsRoot: () => false,
      known: () => [{ pid: 900, startedAtMs: 9_000 }],
      // A check that never answers (a hung ps).
      processStart: () => new Promise<number | null>(() => {}),
      signal: () => {},
      graceMs: 200,
      pollMs: 50,
      signalPassMs: 200,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(result).toEqual({ survivors: [], unconfirmed: [900], discoveryFailed: false });
  });
});
