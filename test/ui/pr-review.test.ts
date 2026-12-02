import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { keptSelection } from "../../client/agents";
import { formatClock } from "../../client/format";
import { settleRpc } from "../../client/rpc-outcome";
import {
  activeRefreshFailure,
  detailLoadProblem,
  gateCardBody,
  historyFocusTarget,
  outputArea,
  refreshProblemLine,
  setupLine,
} from "../../client/run-view";
import { copy } from "../../client/copy";
import { previewDisplay, previewIsCurrent, previewProblem } from "../../client/send-view";
import { STATUS_TIMEOUT_MS } from "../../server/engine/gate";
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
    expect(await settleRpc(async () => rpcFailure("internal", "The daemon is busy."))).toEqual({ ok: false, message: "The daemon is busy.", code: "internal" });
    expect(await settleRpc(async () => Promise.reject(new Error("socket closed")))).toEqual({ ok: false, message: "socket closed" });
    expect(await settleRpc(() => Promise.reject("gone"))).toEqual({ ok: false, message: "gone" });
  });

  it("keeps the refresh handlers from leaving a rejection unhandled or a failure unsaid", () => {
    const panel = source("client/panel/reviews-panel.tsx");
    expect(panel).toContain("settleRpc(() => runChecks({ workspaceId, refresh: true }))");
    expect(panel).toContain("settleRpc(() => gateStatus({ workspaceId, refresh: true }))");
    expect(panel).toContain("setChecksRefreshFailure({ message: outcome.message");
    expect(panel).toContain("setGateRefreshFailure({ message: outcome.message");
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
    expect(dialog).toContain("setPreviewError(previewProblem(outcome))");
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

describe("manual refresh errors", () => {
  it("last until newer data arrives or the settings change", () => {
    const failure = { message: "The daemon is busy.", dataUpdatedAt: 1_000, signature: "s1" };
    expect(activeRefreshFailure(failure, { dataUpdatedAt: 1_000, signature: "s1" })).toBe("The daemon is busy.");
    // An automatic refetch that worked.
    expect(activeRefreshFailure(failure, { dataUpdatedAt: 2_000, signature: "s1" })).toBeUndefined();
    // The settings changed.
    expect(activeRefreshFailure(failure, { dataUpdatedAt: 1_000, signature: "s2" })).toBeUndefined();
    expect(activeRefreshFailure(undefined, { dataUpdatedAt: 0 })).toBeUndefined();
    expect(source("client/panel/reviews-panel.tsx")).toContain("activeRefreshFailure(checksRefreshFailure, current(checks.dataUpdatedAt))");
    expect(source("client/panel/reviews-panel.tsx")).toContain("activeRefreshFailure(gateRefreshFailure, current(gate.dataUpdatedAt))");
  });
});

describe("refresh problems next to a kept result", () => {
  const now = T0 + 5 * 60_000;
  it("are a warning that says how old the result is; red only when nothing can be shown", () => {
    expect(refreshProblemLine({ subject: "gate", message: "The daemon is busy.", kept: true, checkedAt: new Date(T0).toISOString(), now })).toEqual({
      tone: "warning",
      text: "Could not refresh the gate status: The daemon is busy. Showing the result from 5m ago.",
    });
    expect(refreshProblemLine({ subject: "checks", message: "socket closed", kept: true, checkedAt: new Date(T0).toISOString(), now })).toEqual({
      tone: "warning",
      text: "Could not check the setup again: socket closed. Showing the result from 5m ago.",
    });
    expect(refreshProblemLine({ subject: "gate", message: "socket closed", kept: true, now }).text).toBe(
      "Could not refresh the gate status: socket closed. Showing the last result.",
    );
    // A result from just now is just the last result.
    expect(refreshProblemLine({ subject: "gate", message: "socket closed", kept: true, checkedAt: new Date(now - 3_000).toISOString(), now }).text).toBe(
      "Could not refresh the gate status: socket closed. Showing the last result.",
    );
    expect(refreshProblemLine({ subject: "gate", message: "socket closed", kept: true, checkedAt: new Date(now - 40_000).toISOString(), now }).text).toBe(
      "Could not refresh the gate status: socket closed. Showing the result from 40s ago.",
    );
    expect(refreshProblemLine({ subject: "gate", message: "socket closed", kept: false, now })).toEqual({
      tone: "danger",
      text: "Could not get the gate status: socket closed",
    });
    expect(refreshProblemLine({ subject: "checks", message: "socket closed", kept: false, now })).toEqual({
      tone: "danger",
      text: "Could not check the setup: socket closed",
    });
  });

  it("offer Try again after a first check that failed, with names that say what is retried", () => {
    const setup = source("client/panel/setup.tsx");
    expect(setup).toContain('problem?.tone === "danger"');
    expect(setup).toContain("accessibilityLabel={copy.tryAgainChecks}");
    expect(setup).toContain('problem?.tone === "warning" ? <WarningLine');
    expect(source("client/panel/gate-card.tsx")).toContain("accessibilityLabel={copy.tryAgainGate}");
    expect(source("client/panel/gate-card.tsx")).toContain('body === "gate" && problem ? <WarningLine');
    expect(source("client/panel/run-card.tsx")).toContain("accessibilityLabel={copy.tryAgainFullOutput}");
    expect(source("client/send-findings.tsx")).toContain("accessibilityLabel={copy.send.tryAgainPreview}");
  });

  it("names every Try again after what it retries", () => {
    const files = ["client/panel/run-card.tsx", "client/panel/reviews-panel.tsx", "client/panel/gate-card.tsx", "client/panel/setup.tsx", "client/send-findings.tsx"];
    let buttons = 0;
    for (const file of files) {
      const lines = source(file).split("\n");
      lines.forEach((line, index) => {
        if (!line.includes("label={copy.tryAgain}")) return;
        buttons += 1;
        const button = `${line}\n${lines[index + 1] ?? ""}`;
        expect(button, `${file}:${index + 1}`).toMatch(/accessibilityLabel=\{copy\.(send\.)?tryAgain[A-Z]\w*\}/);
      });
    }
    expect(buttons).toBe(7);
  });

  it("says a failed run's button starts a new review, apart from the output's Try again", () => {
    const card = source("client/panel/run-card.tsx");
    expect(card).toContain('label={copy.startAgain} accessibilityLabel={copy.startAgainLabel} icon="Play"');
    expect(copy.startAgain).toBe("Start review again");
    expect(copy.startAgainLabel).toBe("Start the review again");
    expect(copy.tryAgainFullOutput).toBe("Try again to load the full output");
  });
});

describe("sending only what the preview shows", () => {
  const composed = (runId: string, note = "") => ({ runId, text: `${note ? `${note}\n\n` : ""}Entire review of ${runId}`, note });

  it("waits for the preview composed for this run and the current note", () => {
    expect(previewIsCurrent(null, "run-a", "", false)).toBe(false);
    expect(previewIsCurrent(composed("run-a"), "run-a", "", false)).toBe(true);
    // A blank note composes as no note.
    expect(previewIsCurrent(composed("run-a"), "run-a", "   ", false)).toBe(true);
    // The note changed since: the preview on screen is not what would be sent.
    expect(previewIsCurrent(composed("run-a"), "run-a", "Fix it.", false)).toBe(false);
    expect(previewIsCurrent(composed("run-a", "Fix it."), "run-a", "Fix it.", false)).toBe(true);
    expect(previewIsCurrent(composed("run-a"), "run-a", "", true)).toBe(false);
    expect(source("client/send-findings.tsx")).toContain("disabled={!target || !previewShown || (needsConfirmation && !confirmed)}");
  });

  it("does not let a dialog reused for the next run send it with the last run's preview", () => {
    // The panel moved from run A to run B with the dialog mounted and the same (empty) note.
    expect(previewIsCurrent(composed("run-a"), "run-b", "", false)).toBe(false);
    expect(previewDisplay(composed("run-a"), "run-b", "")).toEqual({ kind: "composing", text: "Composing the message…" });
    expect(source("client/send-findings.tsx")).toContain("setPreview({ runId, text: outcome.value.text, note: forNote })");
    expect(source("client/send-findings.tsx")).toContain("previewIsCurrent(preview, runId, note, previewError !== null)");
  });

  it("dims the previous note's message until the new one arrives", () => {
    expect(previewDisplay(composed("run-a"), "run-a", "")).toEqual({ kind: "current", text: "Entire review of run-a" });
    expect(previewDisplay(composed("run-a"), "run-a", "Fix it.")).toEqual({ kind: "stale", text: "Entire review of run-a" });
    expect(previewDisplay(null, "run-a", "")).toEqual({ kind: "composing", text: "Composing the message…" });
    expect(source("client/send-findings.tsx")).toContain('shown.kind === "stale" ? { opacity: 0.5 } : null');
  });

  it("offers no retry when the run is gone", () => {
    expect(previewProblem({ message: "Run run-0001 was not found.", code: "run_not_found" })).toEqual({
      text: "This run is no longer available, so its findings cannot be sent.",
      retryable: false,
    });
    expect(previewProblem({ message: "socket closed", code: "internal" })).toEqual({ text: "Could not compose the message: socket closed", retryable: true });
    expect(previewProblem({ message: "socket closed" }).retryable).toBe(true);
  });
});

describe("results of a run the daemon no longer has", () => {
  it("say so without a retry that cannot help, and other failures keep theirs", () => {
    expect(detailLoadProblem(Object.assign(new Error("Run run-0001 was not found."), { code: "run_not_found" }))).toEqual({
      text: "The full output of this run is no longer available.",
      retryable: false,
    });
    expect(detailLoadProblem(Object.assign(new Error("socket closed"), { code: "internal" }))).toEqual({
      text: "Could not load the full output: socket closed",
      retryable: true,
    });
    expect(detailLoadProblem(new Error("socket closed")).retryable).toBe(true);
    const card = source("client/panel/run-card.tsx");
    expect(card).toContain("retry: (failures, error) => detailLoadProblem(error).retryable && failures < 3");
    expect(card).toContain("if (!load.retryable) return");
    // Once per run: under "Reviewers" in a finished run, in the Output section of a failed one.
    expect(card.match(/<LoadFailed load=\{load\} \/>/g)).toHaveLength(2);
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

  /**
   * A host that records a row before it persists it (as Paseo 0.15 does): a stalled append can
   * still apply its row when it finally runs, and then succeed or fail.
   */
  function recordingHost() {
    const shown: string[] = [];
    let stallNext = false;
    let land: ((outcome: "ok" | "fail") => void) | undefined;
    let current = run();
    let evicted = false;
    let clock = T0;
    const publisher = new TimelinePublisher({
      getRun: () => (evicted ? undefined : current),
      append: (_agentId, item) => {
        const phase = item.data.phase;
        if (!stallNext) {
          shown.push(phase);
          return Promise.resolve();
        }
        stallNext = false;
        return new Promise<void>((resolve, reject) => {
          land = (outcome) => {
            shown.push(phase);
            if (outcome === "ok") resolve();
            else reject(new Error("persisting the row failed"));
          };
        });
      },
      now: () => clock,
      intervalMs: 0,
      appendTimeoutMs: 20,
    });
    return {
      publisher,
      shown,
      stall: () => (stallNext = true),
      land: (outcome: "ok" | "fail") => land?.(outcome),
      set: (next: typeof current) => (current = next),
      evict: () => (evicted = true),
      advance: (ms: number) => (clock += ms),
    };
  }
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  it.each(["ok", "fail"] as const)("repairs a timed-out append that lands late and then reports %s", async (outcome) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const host = recordingHost();
      await host.publisher.track(run());
      host.stall();
      host.set(run({ phase: "judging" }));
      await host.publisher.tick();
      host.set(doneRun());
      host.advance(1_000);
      await host.publisher.tick();
      expect(host.shown.at(-1)).toBe("done");
      expect(host.publisher.size).toBe(0);
      // The stalled "judging" applies now, over "done".
      host.land(outcome);
      await settle();
      expect(host.shown.at(-1)).toBe("judging");
      await host.publisher.tick();
      expect(host.shown.at(-1)).toBe("done");
      expect(host.publisher.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });

  it.each(["ok", "fail"] as const)("repairs with the row a poll saw during backoff, after eviction (%s)", async (outcome) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const host = recordingHost();
      await host.publisher.track(run());
      host.stall();
      host.set(run({ phase: "judging" }));
      // Times out: the next attempt waits for the backoff.
      await host.publisher.tick();
      // A poll during the backoff sees the run done, but may not send it yet.
      host.set(doneRun());
      await host.publisher.tick();
      expect(host.shown.at(-1)).toBe("reviewing");
      host.evict();
      host.land(outcome);
      await settle();
      expect(host.shown.at(-1)).toBe("judging");
      await host.publisher.tick();
      expect(host.shown.at(-1)).toBe("done");
      expect(host.publisher.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });

  it.each(["ok", "fail"] as const)("repairs a late append (%s) after the engine evicted the run", async (outcome) => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const host = recordingHost();
      await host.publisher.track(run());
      host.stall();
      host.set(run({ phase: "judging" }));
      await host.publisher.tick();
      host.set(doneRun());
      host.advance(1_000);
      await host.publisher.tick();
      // Beyond the engine's history: the run is gone, but its newest row was kept for the repair.
      host.evict();
      host.land(outcome);
      await settle();
      expect(host.shown.at(-1)).toBe("judging");
      await host.publisher.tick();
      expect(host.shown.at(-1)).toBe("done");
      expect(host.publisher.size).toBe(0);
      // Nothing is kept once repaired.
      expect((host.publisher as unknown as { unsettled: Map<string, unknown> }).unsettled.size).toBe(0);
    } finally {
      logged.mockRestore();
    }
  });
});

describe("error states after the design review", () => {
  it("derive the gate's timeout copy from the status command's timeout", () => {
    expect(STATUS_TIMEOUT_MS).toBe(30_000);
    expect(copy.gateTimeout).toBe("The status command did not finish within 30 s.");
  });

  it("put a failed gate refresh above the kept result", () => {
    const card = source("client/panel/gate-card.tsx");
    const warning = card.indexOf('body === "gate" && problem ? <WarningLine');
    expect(warning).toBeGreaterThan(-1);
    expect(warning).toBeLessThan(card.indexOf("<Badge label={summary.badge.label}"));
    expect(card.match(/<WarningLine message=\{problem\.text\} \/>/g)).toHaveLength(1);
  });

  it("hide the setup line's refresh while a first failed check offers Try again", () => {
    expect(source("client/panel/setup.tsx")).toContain('{problem?.tone === "danger" ? null : (\n          <IconButton icon="RefreshCw" accessibilityLabel={copy.checkAgain}');
  });

  it("ask no consent to send a run that is gone, and say a stale preview is updating", () => {
    const dialog = source("client/send-findings.tsx");
    expect(dialog).toContain("const runGone = previewError !== null && !previewError.retryable;");
    expect(dialog).toContain('const needsConfirmation = consent === "may-interrupt" && !runGone;');
    expect(dialog).toContain("interrupting && target && !runGone ?");
    expect(dialog).toContain('{!previewError && shown.kind === "stale" ? (');
    expect(copy.send.updatingPreview).toBe("Updating the preview…");
  });

  it("draw a disabled primary button muted, not faded, and keep a busy one on the accent", () => {
    const kit = source("client/ui-kit.tsx");
    expect(kit).toContain('const mutedPrimary = variant === "primary" && disabled && !busy;');
    expect(kit).toContain("opacity: disabled && !mutedPrimary ? 0.5 : 1,");
    expect(kit).toContain("{ borderWidth: 1, borderColor: theme.colors.border, backgroundColor: theme.colors.surface2 }");
    expect(kit).toMatch(/const fg = mutedPrimary\s+\? theme\.colors\.foregroundMuted/);
  });
});
