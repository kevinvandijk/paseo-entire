import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keptSelection } from "../../client/agents";
import { formatClock } from "../../client/format";
import { settleRpc } from "../../client/rpc-outcome";
import { gateCardBody, historyFocusTarget, outputArea, setupLine } from "../../client/run-view";
import { rowJudgeText } from "../../client/timeline-view";
import { FindingsService } from "../../server/findings";
import { APPEND_TIMEOUT_MS, RETRY_WINDOW_MS, TimelinePublisher } from "../../server/timeline";
import { rpcFailure } from "../../shared/rpc";
import { LABEL_MAX_LENGTH, checkSettingsWrite, fitLabel } from "../../shared/settings";
import { T0, doneRun, run } from "./fixtures";

const root = path.resolve(__dirname, "../..");
const source = (file: string) => readFileSync(path.join(root, file), "utf8");

describe("formatClock across daylight saving changes", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  it("calls the previous calendar day Yesterday, however long it was", () => {
    process.env.TZ = "America/New_York";
    // 8 March 2026 has 23 hours there (11:00 EDT on it, noon the next day).
    expect(formatClock("2026-03-08T15:00:00Z", Date.parse("2026-03-09T16:00:00Z"), "en-US")).toMatch(/^Yesterday /);
    // 1 November 2026 has 25 hours.
    expect(formatClock("2026-11-01T16:00:00Z", Date.parse("2026-11-02T17:00:00Z"), "en-US")).toMatch(/^Yesterday /);
    // 23:30 on 8 March, seen at 00:30 on 9 March.
    expect(formatClock("2026-03-09T03:30:00Z", Date.parse("2026-03-09T04:30:00Z"), "en-US")).toMatch(/^Yesterday /);
    expect(formatClock("2026-03-09T13:00:00Z", Date.parse("2026-03-09T16:00:00Z"), "en-US")).toMatch(/^Today /);
    expect(formatClock("2026-03-07T15:00:00Z", Date.parse("2026-03-09T16:00:00Z"), "en-US")).toMatch(/^Mar 7, /);
  });
});

describe("history focus", () => {
  it("expands the run once per request, so a poll does not undo a collapse", () => {
    const runs = [{ id: "run-a" }, { id: "run-b" }];
    expect(historyFocusTarget({ runId: "run-b", seq: 3 }, 0, runs)).toEqual({ runId: "run-b", index: 1 });
    // Handled: later renders (polls) with the same request change nothing.
    expect(historyFocusTarget({ runId: "run-b", seq: 3 }, 3, runs)).toBeUndefined();
    // A new request for the same run expands it again.
    expect(historyFocusTarget({ runId: "run-b", seq: 4 }, 3, runs)).toEqual({ runId: "run-b", index: 1 });
    // Not listed yet: it is handled once the run shows up.
    expect(historyFocusTarget({ runId: "run-c", seq: 5 }, 4, runs)).toBeUndefined();
    expect(historyFocusTarget(undefined, 0, runs)).toBeUndefined();
  });

  it("is wired by request, not by run id", () => {
    const history = source("client/panel/history.tsx");
    expect(history).toContain("historyFocusTarget(focus, handledFocus.current, runs)");
    expect(history).not.toContain("focusRunId");
    expect(source("client/panel/reviews-panel.tsx")).toContain("setFocus({ runId: request.runId, seq: request.seq })");
  });
});

describe("manual refreshes and RPC failures", () => {
  it("turns every RPC result into data, a rejection included", async () => {
    expect(await settleRpc(async () => ({ ok: true as const, gate: null }))).toEqual({ ok: true, value: { ok: true, gate: null } });
    expect(await settleRpc(async () => rpcFailure("internal", "The daemon is busy."))).toEqual({ ok: false, message: "The daemon is busy." });
    expect(await settleRpc(async () => Promise.reject(new Error("socket closed")))).toEqual({ ok: false, message: "socket closed" });
    expect(await settleRpc(() => Promise.reject("gone"))).toEqual({ ok: false, message: "gone" });
  });

  it("keeps the refresh handlers from leaving a rejection unhandled or a failure unsaid", () => {
    const panel = source("client/panel/reviews-panel.tsx");
    expect(panel).toContain("settleRpc(() => runChecks({ workspaceId, refresh: true }))");
    expect(panel).toContain("settleRpc(() => gateStatus({ workspaceId, refresh: true }))");
    expect(panel).toContain("setChecksRefreshError(outcome.message)");
    expect(panel).toContain("setGateRefreshError(outcome.message)");
    expect(panel).toMatch(/\{\.\.\.\(gateError \? \{ error: gateError \} : \{\}\)\}/);
  });
});

describe("the gate card after a failed query", () => {
  it("shows the error with Try again instead of an empty card, and keeps a result it has", () => {
    expect(gateCardBody({ loading: true, refreshing: false, hasGate: false })).toBe("loading");
    expect(gateCardBody({ loading: false, refreshing: true, hasGate: false, error: "x" })).toBe("loading");
    expect(gateCardBody({ loading: false, refreshing: false, hasGate: false, error: "The daemon is busy." })).toBe("error");
    expect(gateCardBody({ loading: false, refreshing: false, hasGate: true, error: "The daemon is busy." })).toBe("gate");
    expect(gateCardBody({ loading: false, refreshing: false, hasGate: false })).toBe("empty");
    expect(source("client/panel/gate-card.tsx")).toContain('body === "error"');
  });
});

describe("finished run details that fail to load", () => {
  it("says so where the output would be, unlike a run without output", () => {
    expect(outputArea({ loading: true })).toBe("loading");
    expect(outputArea({ loading: false, error: "run not found" })).toBe("error");
    expect(outputArea({ loading: false, output: "Verdict: approve." })).toBe("output");
    expect(outputArea({ loading: false })).toBe("none");
    const card = source("client/panel/run-card.tsx");
    expect(card.match(/area === "error"/g)).toHaveLength(2);
    expect(card).toContain("retry: () => void detail.refetch()");
  });
});

describe("the setup line after a failed check", () => {
  it("settles on Setup not checked instead of spinning next to the error", () => {
    expect(setupLine(undefined)).toEqual({ kind: "running", text: "Checking setup…" });
    expect(setupLine(undefined, true)).toEqual({ kind: "unchecked", text: "Setup not checked" });
    // A result, even a stale one, wins over the failure.
    expect(setupLine({ items: [] }, true)).toMatchObject({ kind: "ok" });
    expect(source("client/panel/setup.tsx")).toContain("error !== undefined && !refreshing");
  });
});

describe("send findings dialog", () => {
  it("does not keep an agent that left the list selected", () => {
    const list = [{ id: "default-agent" }, { id: "other" }];
    expect(keptSelection("other", list)).toBe("other");
    expect(keptSelection("closed-agent", list)).toBe("default-agent");
    expect(keptSelection(null, list)).toBe("default-agent");
    expect(keptSelection("closed-agent", [])).toBeNull();
  });

  it("shows a failed preview with Try again instead of loading forever", () => {
    const dialog = source("client/send-findings.tsx");
    expect(dialog).toContain("setSelected((current) => keptSelection(current, list))");
    expect(dialog).toContain("settleRpc(() => client.rpc(previewFindingsRpc");
    expect(dialog).toContain("setPreviewError(copy.send.previewFailed(outcome.message))");
    expect(dialog).toContain("setPreviewAttempt((attempt) => attempt + 1)");
    // The effect starts over (and clears the error) when the note changes or on Try again.
    expect(dialog).toContain("[open, runId, note, previewAttempt]");
  });
});

describe("generated repository labels", () => {
  it("cuts a label over the limit so the save succeeds, and keeps one that fits", async () => {
    const long = "a".repeat(250);
    const fitted = fitLabel(long)!;
    expect(fitted).toHaveLength(LABEL_MAX_LENGTH);
    expect(fitted.endsWith("…")).toBe(true);
    expect(fitLabel(`  ${"b".repeat(200)}  `)).toBe("b".repeat(200));
    expect(fitLabel("   ")).toBeUndefined();
    // Never splits a character outside the BMP.
    expect(fitLabel("😀".repeat(150))!.endsWith("😀…")).toBe(true);

    const { submitRepoForm } = await import("../../client/settings-form");
    const saves: unknown[] = [];
    const location = { key: "/tmp/example-repo", toplevel: "/tmp/example-repo", gitDir: "/tmp/example-repo/.git", commonDir: "/tmp/example-repo/.git", isWorktree: false };
    const outcome = await submitRepoForm({
      target: { kind: "add", path: "" },
      draft: { mode: "profile", profile: "review", command: "", statusCommand: "", markerFile: "", extraPath: "" },
      path: "/tmp/example-repo",
      base: { values: { repos: {} }, revision: "r1" },
      inspect: async () => ({ inspection: { repo: location, label: long, profiles: ["review"], entireSettingsFound: true } }),
      save: async (values) => {
        saves.push(values);
        return true;
      },
    });
    expect(outcome).toMatchObject({ kind: "saved" });
    const saved = saves[0] as { repos: Record<string, { label?: string }> };
    expect(saved.repos["/tmp/example-repo"]?.label).toBe(fitted);
    expect(checkSettingsWrite(saved as never).ok).toBe(true);
  });
});

describe("the judge in a live timeline row", () => {
  it("shows a finished judge as finished while the run is still finishing", () => {
    expect(rowJudgeText({ label: "Claude Code · claude-model-1", state: "waiting" })).toBe(
      "Judge: Claude Code · claude-model-1, starts when every reviewer is done",
    );
    expect(rowJudgeText({ label: "Claude Code · claude-model-1", state: "running" })).toBe("Judge: Claude Code · claude-model-1, combining the reviews");
    expect(rowJudgeText({ label: "Claude Code · claude-model-1", state: "done" })).toBe("Judge: Claude Code · claude-model-1, finished");
    expect(rowJudgeText({ label: "", state: "done" })).toBe("The judge has finished");
    // A state this version does not know shows nothing rather than a wrong line.
    expect(rowJudgeText({ label: "x", state: "paused" })).toBeUndefined();
  });
});

describe("sending findings when Paseo cannot read the agent", () => {
  const service = () =>
    new FindingsService({
      getRun: () => ({ ok: true, run: doneRun() }),
      getRunDetail: () => ({ ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
      gateStatus: async () => ({ ok: true, gate: null }),
      repoLabel: async () => "acme/api",
      now: () => new Date(T0),
    });
  const paseo = (refresh: () => Promise<unknown>) => ({ agents: { ref: () => ({ refresh, send: async () => undefined }) } }) as never;

  it("reports a failed status read as such, logs it, and keeps 'no longer available' for a missing agent", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const failed = await service().send(paseo(() => Promise.reject(new Error("daemon unreachable"))), { runId: "run-0001", agentId: "a1" });
      expect(failed).toEqual(rpcFailure("internal", "Paseo did not report the agent's status. Try again."));
      expect(logged).toHaveBeenCalledWith(expect.stringContaining("Reading an agent's status"), expect.any(Error));
      const missing = await service().send(paseo(async () => null), { runId: "run-0001", agentId: "a1" });
      expect(missing).toEqual(rpcFailure("agent_not_found", "That agent is no longer available."));
    } finally {
      logged.mockRestore();
    }
  });
});

describe("TimelinePublisher when the host fails or stalls", () => {
  function setup(append: (phase: string) => Promise<void>, appendTimeoutMs?: number) {
    let current = run();
    let clock = T0;
    const publisher = new TimelinePublisher({
      getRun: () => current,
      append: (_agentId, item) => append(item.data.phase),
      now: () => clock,
      intervalMs: 0,
      ...(appendTimeoutMs ? { appendTimeoutMs } : {}),
    });
    return { publisher, set: (next: typeof current) => (current = next), advance: (ms: number) => (clock += ms) };
  }

  it("keeps retrying a final row with backoff well past five seconds, then gives up", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      let down = false;
      const attempts: string[] = [];
      const published: string[] = [];
      const t = setup(async (phase) => {
        attempts.push(phase);
        if (down) throw new Error("host restarting");
        published.push(phase);
      });
      await t.publisher.track(run());
      down = true;
      t.set(doneRun());
      // A minute of one-second ticks: backoff spaces the attempts out, and the run stays followed.
      for (let second = 0; second < 60; second += 1) {
        await t.publisher.tick();
        t.advance(1_000);
      }
      expect(t.publisher.size).toBe(1);
      expect(attempts.length - 1).toBeLessThan(12);
      down = false;
      t.advance(30_000);
      await t.publisher.tick();
      expect(published.at(-1)).toBe("done");
      expect(t.publisher.size).toBe(0);

      // A host that never comes back: the run is given up after the retry window.
      const gone = setup(async () => {
        throw new Error("timeline not supported");
      });
      (gone.publisher as unknown as { tracked: Map<string, unknown> }).tracked.set("run-0001", { agentId: "agent-implementer", failures: 0 });
      gone.set(doneRun());
      for (let elapsed = 0; elapsed <= RETRY_WINDOW_MS + 60_000; elapsed += 30_000) {
        await gone.publisher.tick();
        gone.advance(30_000);
      }
      expect(gone.publisher.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });

  it("does not let one stalled append freeze the rows, and follows a late one with the current row", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect(APPEND_TIMEOUT_MS).toBeGreaterThan(1_000);
      let release: (() => void) | undefined;
      let stall = false;
      const published: string[] = [];
      const t = setup((phase) => {
        if (stall) {
          stall = false;
          // Lands only when released, recording the (now older) row it carried.
          return new Promise<void>((resolve) => {
            release = () => {
              published.push(phase);
              resolve();
            };
          });
        }
        published.push(phase);
        return Promise.resolve();
      }, 20);
      await t.publisher.track(run());
      stall = true;
      t.set(run({ phase: "judging" }));
      // Settles after the timeout instead of waiting for the host.
      await t.publisher.tick();
      expect(published).toEqual(["reviewing"]);
      t.set(doneRun());
      t.advance(1_000);
      await t.publisher.tick();
      expect(published).toEqual(["reviewing", "done"]);
      expect(t.publisher.size).toBe(0);
      // The stalled append lands last with its older row: the current one follows it.
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(published.at(-1)).toBe("judging");
      expect(t.publisher.size).toBe(1);
      await t.publisher.tick();
      expect(published.at(-1)).toBe("done");
      expect(t.publisher.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });
});
