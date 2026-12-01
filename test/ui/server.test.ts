import { describe, expect, it } from "vitest";
import { MESSAGE_LIMIT, buildFindingsMessage, FindingsService } from "../../server/findings";
import type { RunState } from "../../shared/run-state";
import { PanelStateBuilder, settingsSignature } from "../../server/panel-state";
import { labelFromRemoteUrl, profilesFromSettings } from "../../server/repo-info";
import { HEARTBEAT_INTERVAL_MS, TimelinePublisher, fitToBudget, minimalRow, projectRun, rowBytes } from "../../server/timeline";
import { RepoResolveError } from "../../server/git";
import { panelStateRpc, rpcFailure } from "../../shared/rpc";
import { TIMELINE_ROW_BUDGET_BYTES, timelineRowSchema } from "../../shared/timeline-row";
import { T0, doneRun, iso, reviewer, run } from "./fixtures";

describe("timeline row projection", () => {
  it("projects a live run into the row schema", () => {
    const row = projectRun(run(), iso(5_000));
    expect(timelineRowSchema.parse(row)).toEqual(row);
    expect(row).toMatchObject({
      runId: "run-0001",
      phase: "reviewing",
      reviewers: [
        { label: "Claude Code · claude-model-a", state: "running", activity: "Running npm test" },
        { label: "Codex · codex-model-b", state: "finished" },
      ],
    });
    expect(row.verdict).toBeUndefined();
  });

  it("projects a finished run with its verdict, findings and first problems", () => {
    const problems = Array.from({ length: 5 }, (_, n) => ({ code: `p${n}`, severity: "warning" as const, title: `Problem ${n}` }));
    const row = projectRun(doneRun({ problems }), iso(110_000));
    expect(row).toMatchObject({
      phase: "done",
      verdict: { value: "Approve with nits", tone: "success", summary: "Small, focused change. One low finding about an off-by-one." },
      findingsCount: 1,
      problemsCount: 5,
      problems: ["Problem 0", "Problem 1", "Problem 2"],
      judge: { label: "Claude Code · claude-model-judge", state: "done" },
    });
  });

  it("stays within the byte budget even with huge, multi-byte content", () => {
    const huge = "界".repeat(50_000);
    const reviewers = Array.from({ length: 30 }, (_, n) =>
      reviewer({ key: `k${n}${huge}`, agent: huge, model: huge, verdict: huge, activity: { summary: `Read ${huge}`, updatedAt: iso(1) } }),
    );
    const problems = Array.from({ length: 40 }, (_, n) => ({ code: `p${n}`, severity: "error" as const, title: huge, paths: ["a"] }));
    const row = projectRun(
      doneRun({ reviewers, problems, judgeSummary: huge, verdict: huge, failure: huge, judge: { agent: huge, model: huge } }),
      iso(1),
    );
    expect(rowBytes(row)).toBeLessThanOrEqual(TIMELINE_ROW_BUDGET_BYTES);
    expect(rowBytes(row)).toBeLessThan(64 * 1024);
    expect(row.reviewers!.length).toBeLessThanOrEqual(8);
    expect(timelineRowSchema.safeParse(row).success).toBe(true);
  });

  it("caps identities and normalizes times, and falls back to a minimal row that always fits", () => {
    const long = "r".repeat(100_000);
    const row = projectRun(run({ id: long, workspaceId: long, startedAt: "2026-03-04T11:00:00.000+01:00" }), iso(5_000));
    expect(rowBytes(row)).toBeLessThanOrEqual(TIMELINE_ROW_BUDGET_BYTES);
    expect(row.runId.length).toBeLessThanOrEqual(200);
    expect(row.startedAt).toBe("2026-03-04T10:00:00.000Z");
    const minimal = minimalRow({ runId: long, workspaceId: long, phase: "done", startedAt: "not a time", updatedAt: iso(1) });
    expect(minimal).toEqual({ runId: long.slice(0, 200), workspaceId: long.slice(0, 200), phase: "done", startedAt: new Date(0).toISOString(), updatedAt: iso(1) });
    expect(rowBytes(fitToBudget({ ...row, failure: "y".repeat(60_000) }, 1_000))).toBeLessThanOrEqual(1_000);
  });

  it("drops detail until a row fits a tight budget", () => {
    const row = projectRun(doneRun({ problems: [{ code: "x", severity: "warning", title: "A problem" }] }), iso(1));
    const fitted = fitToBudget(row, 600);
    expect(rowBytes(fitted)).toBeLessThanOrEqual(rowBytes(row));
    expect(fitted.problems).toBeUndefined();
  });

  it("parses rows leniently: wrong types are dropped, unknown fields kept, identity required", () => {
    const parsed = timelineRowSchema.parse({
      runId: "r",
      workspaceId: "w",
      phase: "from-the-future",
      startedAt: iso(0),
      reviewers: "not a list",
      verdict: { value: "Approve", tone: 7 },
      findingsCount: "three",
      futureField: { anything: true },
    });
    expect(parsed).toMatchObject({ phase: "from-the-future", verdict: { value: "Approve", tone: "neutral" }, futureField: { anything: true } });
    expect(parsed.reviewers).toBeUndefined();
    expect(parsed.findingsCount).toBeUndefined();
    expect(timelineRowSchema.safeParse({ phase: "done" }).success).toBe(false);
  });
});

describe("TimelinePublisher", () => {
  function setup(initial = run()) {
    let current = initial;
    let clock = T0;
    const appended: { agentId: string; phase: string; activity?: string; at: number }[] = [];
    let fail = false;
    const publisher = new TimelinePublisher({
      getRun: () => current,
      append: async (agentId, item) => {
        if (fail) throw new Error("not supported");
        appended.push({ agentId, phase: item.data.phase, activity: item.data.reviewers?.[0]?.activity, at: clock });
      },
      now: () => clock,
      intervalMs: 0,
    });
    return {
      publisher,
      appended,
      set: (next: typeof current) => (current = next),
      advance: (ms: number) => (clock += ms),
      failNext: (value: boolean) => (fail = value),
    };
  }

  it("appends the first row to the starting agent and reports when the host refuses it", async () => {
    const ok = setup();
    expect(await ok.publisher.track(run())).toBe("appended");
    expect(ok.appended).toMatchObject([{ agentId: "agent-implementer", phase: "reviewing" }]);

    const refused = setup();
    refused.failNext(true);
    expect(await refused.publisher.track(run())).toBe("unavailable");
    expect(refused.publisher.size).toBe(0);
    expect(await setup().publisher.track(run({ startingAgentId: undefined }))).toBe("none");
  });

  it("re-appends on structural changes at once, activity at most every 5 s, and a heartbeat every 30 s", async () => {
    const t = setup();
    await t.publisher.track(run());
    const withActivity = (summary: string) =>
      run({ reviewers: [reviewer({ activity: { summary, updatedAt: iso(1) } })] });

    t.set(withActivity("Read a.ts"));
    t.advance(1_000);
    await t.publisher.tick();
    expect(t.appended).toHaveLength(2); // the reviewer list changed: structural

    t.set(withActivity("Read b.ts"));
    t.advance(1_000);
    await t.publisher.tick();
    expect(t.appended).toHaveLength(2); // activity only, too soon
    t.advance(4_000);
    await t.publisher.tick();
    expect(t.appended).toHaveLength(3);
    expect(t.appended[2]?.activity).toBe("Reading b.ts");

    t.advance(HEARTBEAT_INTERVAL_MS - 1);
    await t.publisher.tick();
    expect(t.appended).toHaveLength(3);
    t.advance(1);
    await t.publisher.tick();
    expect(t.appended).toHaveLength(4); // heartbeat

    t.set(run({ phase: "judging", reviewers: [reviewer({ status: "succeeded" })] }));
    await t.publisher.tick();
    expect(t.appended.at(-1)?.phase).toBe("judging");
  });

  it("publishes the final row once and stops following the run", async () => {
    const t = setup();
    await t.publisher.track(run());
    t.set(doneRun());
    await t.publisher.tick();
    expect(t.appended.at(-1)?.phase).toBe("done");
    expect(t.publisher.size).toBe(0);
    await t.publisher.tick();
    expect(t.appended.filter((entry) => entry.phase === "done")).toHaveLength(1);
  });
});

describe("findings message", () => {
  const detail = {
    reviewerOutputs: {
      "claude-code:claude-model-a": "**Verdict:** approve with nits.\n- [low] src/a.ts:39: The window resets on every request.",
      "codex:codex-model-b": "Verdict: approve. Nothing to add.",
    },
    judgeText: "Small, focused change. One low finding about an off-by-one.",
    changedPaths: [],
  };
  const formatTime = () => "Mar 4, 10:00 AM";

  it("follows the spec's format, reviewer text verbatim", () => {
    const text = buildFindingsMessage({
      run: doneRun({
        scope: { branch: "feature/limits", base: "main" },
        problems: [{ code: "checkout-changed", severity: "warning", title: "The checkout changed during the review", paths: ["src/a.ts"] }],
      }),
      detail,
      repoLabel: "acme/api",
      gate: { json: { outcome: "fail", reasons: ["1 open finding needs an answer"] } },
      note: "Fix the low finding.",
      formatTime,
    });
    expect(text).toBe(
      [
        "Fix the low finding.",
        "",
        "Entire review of acme/api, feature/limits vs main (Mar 4, 10:00 AM)",
        "Verdict: Approve with nits",
        "Judge (Claude Code · claude-model-judge): Small, focused change. One low finding about an off-by-one.",
        "",
        "## Claude Code · claude-model-a: Approve with nits",
        "**Verdict:** approve with nits.\n- [low] src/a.ts:39: The window resets on every request.",
        "",
        "## Codex · codex-model-b: Approve",
        "Verdict: approve. Nothing to add.",
        "",
        "Gate status: fail",
        "- 1 open finding needs an answer",
        "",
        "Problems noticed by Entire Reviews:",
        "- The checkout changed during the review: src/a.ts",
        "",
        "Full findings: entire review --findings '20260304T100000'",
      ].join("\n"),
    );
    expect(text).not.toContain("—");
  });

  it("leaves out sections without data", () => {
    const text = buildFindingsMessage({
      run: doneRun({ findingsHandle: undefined, judgeSummary: undefined, judge: undefined }),
      detail: { reviewerOutputs: {}, changedPaths: [] },
      repoLabel: "acme/api",
      formatTime,
    });
    expect(text).toBe("Entire review of acme/api (Mar 4, 10:00 AM)\nVerdict: Approve with nits");
  });

  it("shortens reviewer outputs in proportion when the message is too long", () => {
    const text = buildFindingsMessage({
      run: doneRun(),
      detail: {
        reviewerOutputs: { "claude-code:claude-model-a": "a".repeat(30_000), "codex:codex-model-b": "b".repeat(10_000) },
        changedPaths: [],
      },
      repoLabel: "acme/api",
      formatTime,
    });
    expect(text.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
    expect(text.match(/\[Shortened\. Full text: entire review --findings '20260304T100000'\]/g)).toHaveLength(2);
    const a = (text.match(/a/g) ?? []).length;
    const b = (text.match(/b{100,}/g) ?? [""])[0]!.length;
    expect(a / b).toBeGreaterThan(2.5);
  });
});

describe("findings message budget and gate status", () => {
  const formatTime = () => "Mar 4, 10:00 AM";

  it("never exceeds the limit, whatever the note, judge, gate reasons, problems and reviewers hold", () => {
    const huge = "x".repeat(60_000);
    const reviewers = Array.from({ length: 40 }, (_, n) => reviewer({ key: `k${n}`, model: huge.slice(0, 2_000), status: "succeeded", verdict: huge.slice(0, 1_000) }));
    const text = buildFindingsMessage({
      run: doneRun({
        reviewers,
        judgeSummary: huge,
        findingsHandle: huge.slice(0, 5_000),
        problems: Array.from({ length: 50 }, (_, n) => ({ code: `p${n}`, severity: "warning" as const, title: huge.slice(0, 3_000), paths: [huge.slice(0, 2_000)] })),
      }),
      detail: { reviewerOutputs: Object.fromEntries(reviewers.map((entry) => [entry.key, huge])), judgeText: huge, changedPaths: [] },
      repoLabel: huge.slice(0, 1_000),
      gate: { json: { outcome: huge.slice(0, 2_000), reasons: [huge, huge, huge, huge, huge, huge] } },
      note: huge,
      formatTime,
    });
    expect(text.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
    expect(text.endsWith("]")).toBe(true);
  });

  it("bounds the shortening notice, so a huge findings handle cannot push the message over the limit", () => {
    const huge = "h".repeat(60_000);
    for (const handle of [huge, "20260304T100000"]) {
      const text = buildFindingsMessage({
        run: doneRun({ findingsHandle: handle, judgeSummary: huge, scope: { branch: huge, base: huge } }),
        detail: { reviewerOutputs: { "claude-code:claude-model-a": huge, "codex:codex-model-b": huge }, judgeText: huge, changedPaths: [] },
        repoLabel: huge,
        gate: { json: { status: huge, errors: [huge] } },
        note: huge,
        formatTime: () => huge,
      });
      expect(text.length).toBeLessThanOrEqual(MESSAGE_LIMIT);
      const notices = text.match(/\[Shortened\.[^\]]*\]/g) ?? [];
      expect(notices.length).toBeGreaterThan(0);
      for (const notice of notices) expect(notice.length).toBeLessThanOrEqual(200);
      expect(text).not.toContain(huge.slice(0, 1_000) + "'");
    }
  });

  it("uses the status the run recorded, or labels the current one with when it was checked", async () => {
    const make = (run: RunState) =>
      new FindingsService({
        getRun: () => ({ ok: true, run }),
        getRunDetail: () => ({ ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
        gateStatus: async () => ({ ok: true, gate: { json: { outcome: "pass" }, checkedAt: iso(500_000) } }),
        repoLabel: async () => "acme/api",
        now: () => new Date(T0),
      });
    const recorded = await make(doneRun({ gate: { json: { outcome: "fail" }, checkedAt: iso(100_000) } })).compose("run-0001", undefined);
    expect(recorded.ok && recorded.text).toContain("\nGate status: fail");
    const current = await make(doneRun()).compose("run-0001", undefined);
    expect(current.ok && current.text).toMatch(/Current gate status \(checked [^)]+\): pass/);
  });
});

describe("FindingsService.send", () => {
  function agentApi(status: string, title = "Implementer", capabilities: Record<string, boolean> = {}) {
    const sent: unknown[] = [];
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { status, title, archivedAt: null, capabilities } }),
          send: async (text: string, options: unknown) => sent.push([text, options]),
        }),
      },
    };
    return { paseo: paseo as never, sent };
  }
  const service = () =>
    new FindingsService({
      getRun: () => ({ ok: true, run: doneRun() }),
      getRunDetail: () => ({ ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
      gateStatus: async () => ({ ok: true, gate: null }),
      repoLabel: async () => "acme/api",
      now: () => new Date(T0),
    });

  it("never interrupts a working agent without being told to", async () => {
    const findings = service();
    const busy = agentApi("running");
    expect(await findings.send(busy.paseo, { runId: "run-0001", agentId: "a1" })).toEqual(
      rpcFailure("agent_busy", "Implementer is working. Sending interrupts its turn."),
    );
    expect(busy.sent).toEqual([]);
    // Confirming that a send may interrupt an idle agent is not "Interrupt and send".
    expect(await findings.send(busy.paseo, { runId: "run-0001", agentId: "a1", consent: "may-interrupt" })).toMatchObject({
      ok: false,
      error: { code: "agent_busy" },
    });
    expect(await findings.send(busy.paseo, { runId: "run-0001", agentId: "a1", consent: "interrupt" })).toMatchObject({ ok: true });
    expect(busy.sent).toEqual([[expect.any(String), { activeTurnBehavior: "interrupt" }]]);
  });

  it("reads the agent's status after composing, so one that started working meanwhile is not interrupted", async () => {
    let status = "idle";
    const sent: unknown[] = [];
    const paseo = {
      agents: {
        ref: () => ({
          refresh: async () => ({ agent: { status, title: "Implementer", archivedAt: null } }),
          send: async (text: string, options: unknown) => sent.push([text, options]),
        }),
      },
    } as never;
    const findings = new FindingsService({
      getRun: () => ({ ok: true, run: doneRun() }),
      getRunDetail: () => ({ ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
      // The agent starts a turn while the message is being composed.
      gateStatus: async () => {
        status = "running";
        return { ok: true, gate: null };
      },
      repoLabel: async () => "acme/api",
      now: () => new Date(T0),
    });
    expect(await findings.send(paseo, { runId: "run-0001", agentId: "a1" })).toMatchObject({ ok: false, error: { code: "agent_busy" } });
    expect(sent).toEqual([]);
  });

  it("sends without confirmation only to an agent whose provider can steer, and then steers", async () => {
    const steering = agentApi("idle", "Implementer", { supportsSteering: true });
    expect(await service().send(steering.paseo, { runId: "run-0001", agentId: "a1" })).toMatchObject({ ok: true });
    expect(steering.sent).toEqual([[expect.any(String), { activeTurnBehavior: "steer" }]]);
  });

  it("needs a confirmation for a provider that cannot steer (or does not say), and then sends", async () => {
    const plain = agentApi("idle");
    expect(await service().send(plain.paseo, { runId: "run-0001", agentId: "a1" })).toEqual(
      rpcFailure("confirmation_required", "Sending may interrupt Implementer if it starts working. Confirm to send."),
    );
    expect(plain.sent).toEqual([]);
    expect(await service().send(plain.paseo, { runId: "run-0001", agentId: "a1", consent: "may-interrupt" })).toMatchObject({ ok: true });
    expect(plain.sent).toEqual([[expect.any(String), { activeTurnBehavior: "steer" }]]);
  });

  it("sends to an idle agent and remembers where the findings went", async () => {
    const findings = service();
    const idle = agentApi("idle");
    expect(await findings.send(idle.paseo, { runId: "run-0001", agentId: "a1", note: "Please fix.", consent: "may-interrupt" })).toEqual({
      ok: true,
      agentId: "a1",
      sentAt: iso(0),
    });
    expect(String((idle.sent[0] as unknown[])[0]).startsWith("Please fix.\n\nEntire review of acme/api")).toBe(true);
    expect(findings.sentFor(["run-0001", "run-other"])).toEqual({
      "run-0001": [{ agentId: "a1", agentTitle: "Implementer", at: iso(0) }],
    });
  });

  it("refuses closed agents and unfinished runs", async () => {
    const findings = service();
    expect(await findings.send(agentApi("closed").paseo, { runId: "run-0001", agentId: "a1" })).toMatchObject({
      ok: false,
      error: { code: "agent_not_found" },
    });
    const live = new FindingsService({
      getRun: () => ({ ok: true, run: run() }),
      getRunDetail: () => ({ ok: true, detail: { reviewerOutputs: {}, changedPaths: [] } }),
      gateStatus: async () => ({ ok: true, gate: null }),
      repoLabel: async () => "acme/api",
      now: () => new Date(T0),
    });
    expect(await live.send(agentApi("idle").paseo, { runId: "run-0001", agentId: "a1" })).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
  });
});

describe("panel state", () => {
  const location = { key: "/tmp/example-repo", toplevel: "/tmp/example-repo", gitDir: "/tmp/example-repo/.git", commonDir: "/tmp/example-repo/.git", isWorktree: false };
  function builder(overrides: Partial<ConstructorParameters<typeof PanelStateBuilder>[0]> = {}) {
    return new PanelStateBuilder({
      workspaceDirectory: async () => "/tmp/example-repo",
      resolveRepo: async () => location,
      readSettings: async () => ({ ok: true, settings: { repos: { "/tmp/example-repo": { mode: "profile", profile: "review", extraPath: [] } } } }),
      listRuns: async () => ({ ok: true, runs: [{ ...doneRun(), outputTail: "long output" }] }),
      repoLabel: async () => "acme/api",
      sentFor: () => ({}),
      now: () => T0,
      ...overrides,
    });
  }

  it("describes a configured repository and its runs, without output tails", async () => {
    const reply = await builder().build("ws-example");
    expect(panelStateRpc.output.parse(reply)).toEqual(reply);
    if (!reply.ok || !reply.state) throw new Error("expected a state");
    expect(reply.state.repo).toEqual({
      status: "configured",
      key: "/tmp/example-repo",
      signature: expect.stringMatching(/^[0-9a-f]{12}$/),
      label: "acme/api",
      checkout: "/tmp/example-repo",
      mode: "profile",
      profile: "review",
      command: "entire review --profile review",
      hasStatusCommand: false,
      takesExtraPrompt: true,
    });
    expect(reply.state.runs[0]).not.toHaveProperty("outputTail");
  });

  it("changes the settings signature when any repository setting changes", () => {
    const base = { mode: "command" as const, command: ["scripts/review-gate", "run"], extraPath: [] as string[] };
    const signature = settingsSignature(base);
    expect(settingsSignature({ ...base })).toBe(signature);
    expect(settingsSignature({ ...base, extraPath: ["/opt/tools/bin"] })).not.toBe(signature);
    expect(settingsSignature({ ...base, statusCommand: ["scripts/review-gate", "status"] })).not.toBe(signature);
  });

  it("answers an unchanged poll with the version alone", async () => {
    const panel = builder();
    const first = await panel.build("ws-example");
    if (!first.ok) throw new Error("expected ok");
    expect(await panel.build("ws-example", first.version)).toEqual({ ok: true, version: first.version });
    expect(await panel.build("ws-example", "older")).toHaveProperty("state");
  });

  it("reports unconfigured and non-git workspaces as states, not errors", async () => {
    const unconfigured = await builder({ readSettings: async () => ({ ok: true, settings: { repos: {} } }) }).build("ws-example");
    expect(unconfigured).toMatchObject({ ok: true, state: { repo: { status: "unconfigured", label: "acme/api" } } });
    const notGit = await builder({
      resolveRepo: async () => {
        throw new RepoResolveError("not_a_git_repo", "not a repo");
      },
    }).build("ws-example");
    expect(notGit).toMatchObject({ ok: true, state: { repo: { status: "not-git", label: "example-repo" }, runs: [] } });
  });
});

describe("repository info", () => {
  it("reads owner/name from common remote URL forms", () => {
    expect(labelFromRemoteUrl("git@github.com:acme/api.git\n")).toBe("acme/api");
    expect(labelFromRemoteUrl("https://github.com/acme/api")).toBe("acme/api");
    expect(labelFromRemoteUrl("ssh://git@example.com:2222/group/acme/api.git")).toBe("acme/api");
    expect(labelFromRemoteUrl("/tmp/local-mirror")).toBeUndefined();
    expect(labelFromRemoteUrl("not a url")).toBeUndefined();
  });

  it("lists Entire review profiles in either shape", () => {
    expect(profilesFromSettings({ review_profiles: { review: {}, quick: {} } })).toEqual(["review", "quick"]);
    expect(profilesFromSettings({ review_profiles: [{ name: "review" }, "quick", { other: 1 }] })).toEqual(["review", "quick"]);
    expect(profilesFromSettings({})).toEqual([]);
    expect(profilesFromSettings(null)).toEqual([]);
  });
});

describe("send consent rules", () => {
  it("covers every combination of status, steering and consent", async () => {
    const { canSteer, decideSend, requiredConsent } = await import("../../shared/send-consent");
    expect(canSteer(undefined)).toBe(false);
    expect(canSteer({ supportsStreaming: true })).toBe(false);
    expect(canSteer({ supportsSteering: true })).toBe(true);
    // All 12 inputs: working × can steer × consent.
    const cases: [boolean, boolean, "may-interrupt" | "interrupt" | undefined, string][] = [
      [false, true, undefined, "send:steer"],
      [false, true, "may-interrupt", "send:steer"],
      // "Interrupt and send" chosen while the agent looked busy: it has no turn to interrupt now.
      [false, true, "interrupt", "send:interrupt"],
      [false, false, undefined, "confirm"],
      [false, false, "may-interrupt", "send:steer"],
      [false, false, "interrupt", "send:interrupt"],
      [true, true, undefined, "busy"],
      [true, true, "may-interrupt", "busy"],
      [true, true, "interrupt", "send:interrupt"],
      [true, false, undefined, "busy"],
      [true, false, "may-interrupt", "busy"],
      [true, false, "interrupt", "send:interrupt"],
    ];
    expect(new Set(cases.map(([working, steers, consent]) => JSON.stringify([working, steers, consent ?? null]))).size).toBe(12);
    for (const [working, steers, consent, expected] of cases) {
      const decision = decideSend({ working, canSteer: steers }, consent);
      const label = JSON.stringify({ working, steers, consent });
      expect(decision.kind === "send" ? `send:${decision.behavior}` : decision.kind, label).toBe(expected);
      // Without "Interrupt and send" a send never interrupts, a working agent is never sent to,
      // and a provider that cannot steer is never sent to without any confirmation.
      if (consent !== "interrupt" && decision.kind === "send") expect(decision.behavior, label).toBe("steer");
      if (working && consent !== "interrupt") expect(decision.kind, label).toBe("busy");
      if (!steers && consent === undefined) expect(decision.kind, label).not.toBe("send");
    }
    expect(requiredConsent({ working: true, canSteer: true })).toBe("interrupt");
    expect(requiredConsent({ working: false, canSteer: false })).toBe("may-interrupt");
    expect(requiredConsent({ working: false, canSteer: true })).toBeUndefined();
  });
});
