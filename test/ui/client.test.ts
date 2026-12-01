import { afterEach, describe, expect, it } from "vitest";
import { agentChoices } from "../../client/agents";
import { displayPath, elapsedMs, formatRelative, homeOf } from "../../client/format";
import { FORM_ERRORS, pathErrorMessage, unknownProfile, validateRepoDraft } from "../../client/repo-draft";
import {
  canStop,
  countsLine,
  failureReason,
  finishedTitle,
  historyLine,
  judgeLine,
  pollIntervalMs,
  reviewerLines,
  runStatus,
  setupLine,
  splitRuns,
  subStepLine,
} from "../../client/run-view";
import { createSaveGuard } from "../../client/save-guard";
import { startError } from "../../client/start-review";
import { rowReviewerLine, rowSummary } from "../../client/timeline-view";
import { describeGateValue, gateMessageLines, humanizeKey, itemLabel, summarizeGate } from "../../shared/gate-summary";
import {
  activityLabel,
  findingsCommand,
  formatDuration,
  formatTimer,
  formatTokens,
  quoteShellArgument,
  splitJudgeLine,
  verdictDisplay,
} from "../../shared/review-format";
import { projectRun } from "../../server/timeline";
import { T0, doneRun, iso, reviewer, run } from "./fixtures";

const savedTz = process.env.TZ;
afterEach(() => {
  if (savedTz === undefined) delete process.env.TZ;
  else process.env.TZ = savedTz;
});

describe("display formats", () => {
  it("formats timers, durations and tokens like the spec", () => {
    expect(formatTimer(42_000)).toBe("0:42");
    expect(formatTimer(64_000)).toBe("1:04");
    expect(formatTimer(725_000)).toBe("12:05");
    expect(formatTimer(3_730_000)).toBe("1:02:10");
    expect(formatDuration(18_000)).toBe("18s");
    expect(formatDuration(108_000)).toBe("1m 48s");
    expect(formatDuration(3_720_000)).toBe("1h 2m");
    expect(formatTokens(950)).toBe("950 tokens");
    expect(formatTokens(8_400)).toBe("8.4k tokens");
    expect(formatTokens(182_000)).toBe("182k tokens");
    expect(formatTokens(1_200_000)).toBe("1.2M tokens");
  });

  it("formats relative times and paths", () => {
    expect(formatRelative(iso(0), T0 + 5_000)).toBe("just now");
    expect(formatRelative(iso(0), T0 + 40_000)).toBe("40s ago");
    expect(formatRelative(iso(0), T0 + 120_000)).toBe("2m ago");
    expect(formatRelative(iso(0), T0 + 3 * 3_600_000)).toBe("3h ago");
    expect(elapsedMs(iso(0), iso(5_000), T0 + 99_000)).toBe(5_000);
    expect(elapsedMs(undefined, undefined, T0)).toBe(0);
    expect(displayPath("/Users/you/dev/acme/api/src/a.ts", { checkout: "/Users/you/dev/acme/api" })).toBe("src/a.ts");
    expect(displayPath("/Users/you/dev/acme/api", { home: homeOf("/Users/you/dev/acme/api") })).toBe("~/dev/acme/api");
    expect(homeOf("/tmp/x")).toBeUndefined();
  });

  it("normalizes verdicts and splits the judge line", () => {
    expect(verdictDisplay("approve-with-nits")).toEqual({ value: "Approve with nits", tone: "success", known: true });
    expect(verdictDisplay("Changes requested.")).toMatchObject({ value: "Request changes", tone: "danger" });
    expect(verdictDisplay("blocked")).toMatchObject({ value: "Block", tone: "danger" });
    expect(verdictDisplay("neutral")).toMatchObject({ value: "Comment", tone: "neutral" });
    expect(verdictDisplay("looks fine")).toMatchObject({ value: "Looks fine", tone: "neutral" });
    expect(verdictDisplay(undefined)).toEqual({ value: "No verdict", tone: "neutral", known: false });
    expect(splitJudgeLine("approve — small, focused change")).toEqual({ verdict: "approve", summary: "Small, focused change" });
    expect(splitJudgeLine("request changes because of the limiter")).toEqual({
      verdict: "request changes",
      summary: "Request changes because of the limiter",
    });
  });

  it("words tracker summaries like the panel, at most 60 characters", () => {
    expect(activityLabel("Read src/limits/window.ts")).toBe("Reading src/limits/window.ts");
    expect(activityLabel("Bash: npm test")).toBe("Running npm test");
    expect(activityLabel("Shell: git diff")).toBe("Running git diff");
    expect(activityLabel("Edit src/a.ts")).toBe("Editing src/a.ts");
    expect(activityLabel("Grep in src")).toBe("Searching in src");
    expect(activityLabel("Writing review")).toBe("Writing the review");
    expect(activityLabel("Tool: lookup")).toBe("Using lookup");
    expect(activityLabel("Thinking")).toBe("Thinking");
    expect(activityLabel(`Read ${"a/".repeat(60)}`)).toHaveLength(60);
  });

  it("quotes shell arguments so pasted commands run nothing else", () => {
    expect(quoteShellArgument("/Users/you/dev/it's api")).toBe("'/Users/you/dev/it'\\''s api'");
    expect(findingsCommand("20261112T182904")).toBe("entire review --findings '20261112T182904'");
  });
});

describe("run view mapping", () => {
  it("puts the active run in the card and the rest in History", () => {
    const older = doneRun({ id: "run-old" });
    const live = run({ id: "run-live" });
    expect(splitRuns([live, older])).toEqual({ card: live, history: [older] });
    expect(splitRuns([older, doneRun({ id: "run-older" })]).card?.id).toBe("run-old");
    expect(splitRuns([])).toEqual({ history: [] });
  });

  it("polls every 2 s with an active run and every 10 s otherwise", () => {
    expect(pollIntervalMs([run()])).toBe(2_000);
    expect(pollIntervalMs([doneRun()])).toBe(10_000);
    expect(pollIntervalMs(undefined)).toBe(10_000);
  });

  it("describes live phases", () => {
    expect(subStepLine(run({ phase: "starting" }), { mode: "profile" })).toBe("Waiting for Entire to start the reviewers");
    expect(subStepLine(run({ phase: "starting", subStep: undefined }), { mode: "command" })).toBe("Running entire review --profile review");
    expect(subStepLine(run({ phase: "checking", subStep: "Checking setup" }))).toBe("Checking setup");
    expect(subStepLine(run())).toBe("1 of 2 reviewers done");
    expect(subStepLine(run({ reviewers: [reviewer(), reviewer({ key: "b" })] }))).toBe("2 reviewers working");
    expect(subStepLine(run({ phase: "judging", judge: { agent: "claude-code", model: "m" } }))).toBe("Claude Code · m is combining the reviews");
    expect(subStepLine(run({ phase: "finishing", subStep: "Running scripts/review-gate status" }))).toBe("Running scripts/review-gate status");
  });

  it("maps reviewer states to icons and lines", () => {
    const now = T0 + 60_000;
    const lines = reviewerLines(
      run({
        reviewers: [
          reviewer({ status: "pending", pid: undefined }),
          reviewer({ startedAt: iso(55_000) }),
          reviewer({ startedAt: iso(0) }),
          reviewer({ activity: { summary: "Read a.ts", updatedAt: iso(10_000), turns: 6, inputTokens: 180_000, outputTokens: 2_000 } }),
          reviewer({ status: "finished" }),
          reviewer({ status: "succeeded", verdict: "approve", endedAt: iso(41_000), findings: { total: 0, bySeverity: {} } }),
          reviewer({ status: "succeeded", verdict: "approve", inManifest: false, endedAt: iso(41_000) }),
          reviewer({ status: "failed", endedAt: iso(20_000) }),
          reviewer({ status: "unknown" }),
        ],
      }),
      now,
    );
    expect(lines.map((line) => [line.state, line.status.kind, line.text])).toEqual([
      ["waiting", "circle", "Waiting to start"],
      ["running", "spinner", "Starting"],
      ["running", "spinner", "Running · live activity unavailable"],
      ["running", "spinner", "Reading a.ts · quiet for 50s"],
      ["finished", "check", "Finished, waiting for the others"],
      ["succeeded", "check", "No findings · 40s"],
      ["unrecorded", "warning", "40s"],
      ["failed", "x", "Failed · 19s"],
      ["unknown", "circle", "Status unknown"],
    ]);
    expect(lines[3]?.meta).toBe("6 turns · 182k tokens · 0:59");
    expect(lines[5]?.badge).toEqual({ label: "Approve", tone: "success" });
    expect(lines[6]?.badge).toEqual({ label: "Not recorded", tone: "warning" });
  });

  it("shows the judge waiting, then combining", () => {
    expect(judgeLine(run(), T0)).toMatchObject({ state: "waiting", text: "Starts when every reviewer is done" });
    expect(judgeLine(run({ phase: "judging", judge: { agent: "claude-code", model: "m", startedAt: iso(0) } }), T0 + 4_000)).toMatchObject({
      state: "running",
      label: "Claude Code · m",
      text: "Combining the reviews · 0:04",
    });
    expect(judgeLine(doneRun(), T0)).toBeUndefined();
  });

  it("picks the header icon from the outcome", () => {
    expect(runStatus(doneRun()).kind).toBe("check");
    expect(runStatus(doneRun()).tone).toBe("success");
    expect(runStatus(doneRun({ verdict: "request-changes" }))).toMatchObject({ kind: "alert", tone: "danger" });
    expect(runStatus(doneRun({ problems: [{ code: "x", severity: "warning", title: "t" }] }))).toMatchObject({ kind: "warning" });
    expect(runStatus(run({ phase: "failed" }))).toMatchObject({ kind: "x", tone: "danger" });
    expect(runStatus(run({ phase: "stopped" }))).toMatchObject({ kind: "stop" });
    expect(runStatus(run())).toMatchObject({ kind: "spinner" });
  });

  it("titles and counts finished runs", () => {
    expect(finishedTitle(doneRun(), T0)).toBe("Review complete · 1m 48s");
    expect(finishedTitle(run({ phase: "failed", endedAt: iso(22_000) }), T0)).toBe("Review failed · 22s");
    expect(countsLine(doneRun())).toBe("2 reviewers · 1 finding (1 low)");
    expect(countsLine(doneRun({ findings: { total: 0, bySeverity: {} }, verdict: "approve" }))).toBe("2 reviewers · No findings");
    expect(failureReason(run({ phase: "failed", exitCode: 1, failure: undefined }))).toBe(
      "entire review --profile review exited with code 1 before Entire produced a result.",
    );
    expect(failureReason(run({ phase: "failed", failure: "Could not start entire: ENOENT" }))).toBe("Could not start entire: ENOENT");
  });

  it("offers Stop only for plugin runs that are still running", () => {
    expect(canStop(run())).toBe(true);
    expect(canStop(run({ phase: "finishing" }))).toBe(true);
    expect(canStop(run({ origin: "external" }))).toBe(false);
    expect(canStop(run({ stopRequested: true }))).toBe(false);
    expect(canStop(doneRun())).toBe(false);
  });

  it("builds History lines with origin and problems", () => {
    const line = historyLine(doneRun({ problems: [{ code: "x", severity: "warning", title: "t" }] }), T0 + 200_000, "Implementer");
    expect(line.title).toBe("Approve with nits · 1 finding (1 low)");
    expect(line.meta.map((part) => part.text)).toEqual([expect.stringMatching(/^Today /), "1m 48s", "From Implementer", "1 problem"]);
    expect(line.meta.at(-1)?.tone).toBe("warning");
    expect(historyLine(run({ phase: "failed", exitCode: 1, origin: "external", endedAt: iso(18_000) }), T0).title).toBe("Failed · exit code 1");
    expect(historyLine(doneRun({ verdict: undefined, judgeSummary: undefined }), T0).title).toBe("Done · no verdict");
  });

  it("summarizes the setup line from checks", () => {
    expect(setupLine(undefined)).toEqual({ kind: "running", text: "Checking setup…" });
    expect(setupLine({ items: [], entireVersion: "0.13.2" })).toMatchObject({ kind: "ok", text: "Ready · Entire 0.13.2" });
    expect(setupLine({ items: [{ level: "warning", title: "a" }, { level: "warning", title: "b" }, { level: "info", title: "c" }], entireVersion: "0.13.2" })).toMatchObject({
      kind: "warnings",
      text: "Ready with 2 warnings · Entire 0.13.2",
    });
    expect(setupLine({ items: [{ level: "blocker", title: "Entire not found" }] })).toMatchObject({ kind: "blocker", text: "Cannot start: Entire not found" });
  });
});

describe("timeline row view", () => {
  it("summarizes live, finished, failed and unknown rows", () => {
    const live = projectRun(run(), iso(5_000));
    expect(rowSummary(live, T0 + 64_000).segments.map((segment) => segment.text)).toEqual(["Entire review", "Reviewing", "1 of 2 done", "1:04"]);
    const done = projectRun(doneRun(), iso(108_000));
    const summary = rowSummary(done, T0 + 200_000);
    expect(summary.segments.map((segment) => segment.text)).toEqual(["Entire review", "Approve with nits", "1 finding", "1m 48s"]);
    expect(summary.segments[1]?.tone).toBe("success");
    expect(summary.accessibility).toBe("Entire review, Approve with nits, 1 finding, 1m 48s");
    const failed = rowSummary(projectRun(run({ phase: "failed", exitCode: 1, endedAt: iso(22_000) }), iso(22_000)), T0 + 30_000);
    expect(failed.segments.map((segment) => segment.text)).toEqual(["Entire review failed", "exit code 1", "22s"]);
    expect(failed.failed).toBe(true);
    expect(rowSummary({ runId: "r", workspaceId: "w", phase: "teleporting", startedAt: iso(0) }, T0).segments.map((s) => s.text)).toEqual([
      "Entire review",
      "Updating",
    ]);
  });

  it("stops the timer of a row with no update for 90 s", () => {
    const row = projectRun(run(), iso(5_000));
    expect(rowSummary(row, T0 + 5_000 + 89_000).stale).toBe(false);
    const stale = rowSummary(row, T0 + 5_000 + 91_000);
    expect(stale.stale).toBe(true);
    expect(stale.segments.at(-1)?.text).toMatch(/^No update since /);
  });

  it("describes reviewers in the expanded row", () => {
    expect(rowReviewerLine({ label: "Codex · m", state: "running", activity: "Running npm test", startedAt: iso(0) }, "reviewing", T0 + 64_000).text).toBe(
      "Running npm test · 1:04",
    );
    expect(rowReviewerLine({ label: "Codex · m", state: "succeeded", verdict: "Approve", findings: 0, tone: "success" }, "done", T0).text).toBe(
      "Approve, no findings",
    );
  });
});

describe("gate status summary", () => {
  it("picks a badge and reasons from common keys", () => {
    expect(summarizeGate({ outcome: "fail", reasons: ["a", "b", "c", "d", "e", "f", "g"] })).toEqual({
      badge: { label: "Fail", tone: "danger" },
      bullets: ["a", "b", "c", "d", "e"],
      more: 2,
      recognized: true,
    });
    expect(summarizeGate({ ok: true })).toMatchObject({ badge: { label: "Pass", tone: "success" } });
    expect(summarizeGate({ status: "pending" }).badge?.tone).toBe("warning");
    expect(summarizeGate({ anything: 1 })).toEqual({ bullets: [], more: 0, recognized: false });
    expect(summarizeGate([1, 2])).toEqual({ bullets: [], more: 0, recognized: false });
    expect(gateMessageLines({ outcome: "fail", reasons: ["1 open finding needs an answer"] })).toEqual([
      "Gate status: fail",
      "- 1 open finding needs an answer",
    ]);
    expect(gateMessageLines({ anything: 1 })).toEqual([]);
  });

  it("describes values for the tree", () => {
    expect(humanizeKey("roundsComplete")).toBe("Rounds complete");
    expect(humanizeKey("last_round")).toBe("Last round");
    expect(itemLabel({ slot: "codex" }, 0)).toBe("codex");
    expect(itemLabel("x", 2)).toBe("3");
    expect(describeGateValue("0123456789abcdef0123456789")).toEqual({ kind: "hex", short: "0123456789ab…", full: "0123456789abcdef0123456789" });
    expect(describeGateValue("2026-03-04T10:00:00Z")).toEqual({ kind: "time", iso: "2026-03-04T10:00:00Z" });
    expect(describeGateValue(null)).toEqual({ kind: "none" });
    expect(describeGateValue({ a: 1, b: 2 })).toEqual({ kind: "object", count: 2 });
    expect(describeGateValue("x".repeat(200))).toMatchObject({ kind: "text", long: true });
  });
});

describe("starting from an agent", () => {
  it("maps start errors to the spec's toasts and opens the panel where it helps", () => {
    expect(startError("repo_not_configured", "")).toEqual({ message: "Set up Entire Reviews for this repository first.", openPanel: true });
    expect(startError("not_a_git_repo", "")).toEqual({ message: "Entire reviews need a git repository.", openPanel: false });
    expect(startError("blocker", "Entire not found", "entire-missing")).toEqual({
      message: "Entire was not found. See the Entire Reviews panel.",
      openPanel: true,
    });
    expect(startError("run_active", "busy")).toEqual({ message: "A review is already running in this workspace.", openPanel: true });
    expect(startError("invalid_input", "An extra prompt only works with an Entire profile.")).toEqual({
      message: "This repository runs a custom command, which does not take an extra prompt.",
      openPanel: false,
    });
    expect(startError("internal", "boom")).toEqual({ message: "Could not start the review: boom", openPanel: false });
  });
});

describe("send findings targets", () => {
  it("lists the workspace's open agents, the starting agent first, then by last activity", () => {
    const agent = (id: string, overrides: Record<string, unknown> = {}) => ({
      id,
      workspaceId: "ws-example",
      title: `Agent ${id}`,
      provider: "claude",
      model: "claude-model-a",
      status: "idle",
      updatedAt: iso(0),
      ...overrides,
    });
    const choices = agentChoices(
      [
        agent("a", { updatedAt: iso(1_000) }),
        agent("b", { updatedAt: iso(5_000), status: "running" }),
        agent("c", { status: "closed" }),
        agent("d", { workspaceId: "ws-other" }),
        agent("e", { title: null, provider: "codex", pendingPermissions: [{}] }),
      ],
      "ws-example",
      "a",
    );
    expect(choices.map((choice) => [choice.id, choice.title, choice.detail, choice.working])).toEqual([
      ["a", "Agent a", "Claude Code · claude-model-a · Idle", false],
      ["b", "Agent b", "Claude Code · claude-model-a · Working", true],
      ["e", "Untitled agent", "Codex · claude-model-a · Needs input", false],
    ]);
  });
});

describe("settings form", () => {
  const draft = { mode: "profile" as const, profile: "", command: "", statusCommand: "", markerFile: "", extraPath: "" };

  it("requires a profile or a command with the spec's messages", () => {
    expect(validateRepoDraft(draft)).toEqual({ ok: false, errors: { profile: FORM_ERRORS.profileRequired } });
    expect(validateRepoDraft({ ...draft, profile: "my review" })).toMatchObject({ ok: false, errors: { profile: FORM_ERRORS.profileSpaces } });
    expect(validateRepoDraft({ ...draft, mode: "command" })).toMatchObject({ ok: false, errors: { command: FORM_ERRORS.commandRequired } });
    expect(validateRepoDraft({ ...draft, profile: "review", markerFile: "../lock" })).toMatchObject({
      ok: false,
      errors: { markerFile: 'The path cannot contain "..".' },
    });
    expect(validateRepoDraft({ ...draft, profile: "review", extraPath: "/opt/bin:~/bin" })).toMatchObject({
      ok: false,
      errors: { extraPath: 'Use an absolute path ("~" is not expanded).' },
    });
    expect(validateRepoDraft({ ...draft, profile: "review" })).toEqual({ ok: true, repo: { mode: "profile", profile: "review", extraPath: [] } });
  });

  it("explains paths the daemon could not use", () => {
    expect(pathErrorMessage("not_a_git_repo", "/x is not a directory.")).toBe(FORM_ERRORS.pathMissing);
    expect(pathErrorMessage("not_a_git_repo", "/x is not inside a git checkout")).toBe(FORM_ERRORS.notGit);
    expect(pathErrorMessage("invalid_input", "x")).toBe(FORM_ERRORS.pathAbsolute);
  });

  it("warns about a profile Entire's settings do not list, without blocking", () => {
    expect(unknownProfile({ ...draft, profile: "reviw" }, ["review", "quick"])).toBe("reviw");
    expect(unknownProfile({ ...draft, profile: "review" }, ["review"])).toBeUndefined();
    expect(unknownProfile({ ...draft, profile: "anything" }, [])).toBeUndefined();
  });
});

describe("settings form save guard", () => {
  function deferred<Value>() {
    let resolve!: (value: Value) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<Value>((ok, fail) => {
      resolve = ok;
      reject = fail;
    });
    return { promise, resolve, reject };
  }

  it("ignores closing or discarding while a save is pending, and allows it once the save settles", async () => {
    const states: boolean[] = [];
    const guard = createSaveGuard((saving) => states.push(saving));
    let closed = 0;
    const close = guard.guard(() => (closed += 1));

    const pending = deferred<boolean>();
    const saving = guard.run(() => pending.promise);
    expect(guard.saving).toBe(true);
    close();
    expect(closed).toBe(0);

    pending.resolve(true);
    expect(await saving).toBe(true);
    expect(guard.saving).toBe(false);
    close();
    expect(closed).toBe(1);
    expect(states).toEqual([true, false]);
  });

  it("re-enables the form when a save fails", async () => {
    const guard = createSaveGuard(() => {});
    let closed = 0;
    const close = guard.guard(() => (closed += 1));
    const failing = deferred<boolean>();
    const saving = guard.run(() => failing.promise);
    close();
    failing.reject(new Error("conflict"));
    await expect(saving).rejects.toThrow("conflict");
    expect(guard.saving).toBe(false);
    close();
    expect(closed).toBe(1);
  });

  it("stays saving until every overlapping save settles", async () => {
    const guard = createSaveGuard(() => {});
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    const a = guard.run(() => first.promise);
    const b = guard.run(() => second.promise);
    first.resolve(true);
    await a;
    expect(guard.saving).toBe(true);
    second.resolve(false);
    await b;
    expect(guard.saving).toBe(false);
  });
});

describe("review round 1 regressions", () => {
  it("shows problems on every terminal card, right after the outcome", async () => {
    const { finishedSections } = await import("../../client/run-view");
    const problems = [{ code: "processes-survived", severity: "warning" as const, title: "Processes may still be running" }];
    expect(finishedSections(run({ phase: "stopped", problems }))).toEqual(["stopped", "problems", "reviewers", "notes"]);
    expect(finishedSections(run({ phase: "failed", problems }))).toEqual(["failure", "problems", "output", "actions", "notes"]);
    expect(finishedSections(doneRun({ problems }))).toEqual(["verdict", "problems", "reviewers", "browse", "notes"]);
    expect(finishedSections(run({ phase: "stopped" }))).not.toContain("problems");
    const row = projectRun(run({ phase: "stopped", problems, endedAt: iso(42_000) }), iso(42_000));
    expect(rowSummary(row, T0 + 50_000).segments.map((segment) => segment.text)).toEqual(["Entire review stopped", "1 problem", "42s"]);
  });

  it("keeps the form saving through the folder inspection, so Cancel cannot slip in before the save", async () => {
    const { submitRepoForm } = await import("../../client/settings-form");
    const guard = createSaveGuard(() => {});
    let closed = 0;
    const close = guard.guard(() => (closed += 1));
    let finishInspection!: () => void;
    const saves: unknown[] = [];
    const location = { key: "/tmp/example-repo", toplevel: "/tmp/example-repo", gitDir: "/tmp/example-repo/.git", commonDir: "/tmp/example-repo/.git", isWorktree: false };
    const submitting = guard.run(() =>
      submitRepoForm({
        target: { kind: "add", path: "" },
        draft: { mode: "profile", profile: "review", command: "", statusCommand: "", markerFile: "", extraPath: "" },
        path: "/tmp/example-repo",
        base: { values: { repos: {} }, revision: "r1" },
        inspect: () =>
          new Promise((resolve) => {
            finishInspection = () => resolve({ inspection: { repo: location, label: "acme/api", profiles: ["review"], entireSettingsFound: true } });
          }),
        save: async (values, revision) => {
          saves.push([values, revision]);
          return true;
        },
      }),
    );
    await Promise.resolve();
    expect(guard.saving).toBe(true);
    close();
    expect(closed).toBe(0);
    finishInspection();
    expect(await submitting).toMatchObject({ kind: "saved", key: "/tmp/example-repo" });
    expect(saves).toHaveLength(1);
    close();
    expect(closed).toBe(1);
  });

  it("validates only the fields the form shows, and shows the optional gate fields in both modes", async () => {
    const { submitRepoForm, visibleFields } = await import("../../client/settings-form");
    expect(visibleFields("profile")).toEqual(["mode", "profile", "statusCommand", "markerFile", "extraPath"]);
    expect(visibleFields("command")).toEqual(["mode", "command", "statusCommand", "markerFile", "extraPath"]);
    const base = { values: { repos: { "/tmp/example-repo": { mode: "profile" as const, profile: "review", extraPath: [] } } }, revision: "r1" };
    const submit = (draft: Partial<RepoDraftInput>) =>
      submitRepoForm({
        target: { kind: "edit", key: "/tmp/example-repo" },
        draft: { mode: "profile", profile: "review", command: "", statusCommand: "", markerFile: "", extraPath: "", ...draft },
        path: "/tmp/example-repo",
        base,
        inspect: async () => ({ error: "unused" }),
        save: async () => true,
      });
    // The custom command is hidden in profile mode: an unfinished one never blocks the save.
    expect(await submit({ command: "'unterminated" })).toMatchObject({ kind: "saved" });
    // A bad marker is shown in both modes, so it is reported where the person can fix it.
    const invalid = await submit({ markerFile: "../lock" });
    expect(invalid).toMatchObject({ kind: "invalid", errors: { markerFile: 'The path cannot contain "..".' } });
    for (const field of Object.keys((invalid as { errors: object }).errors)) expect(visibleFields("profile")).toContain(field);
  });

  it("saves against the reloaded revision and values, and reports a failed save", async () => {
    const { submitRepoForm } = await import("../../client/settings-form");
    const saves: [unknown, string][] = [];
    const reloaded = {
      values: { repos: { "/tmp/example-repo": { mode: "profile" as const, profile: "old", extraPath: [], label: "acme/api" }, "/tmp/other": { mode: "profile" as const, profile: "x", extraPath: [] } } },
      revision: "r2",
    };
    const outcome = await submitRepoForm({
      target: { kind: "edit", key: "/tmp/example-repo" },
      draft: { mode: "profile", profile: "review", command: "", statusCommand: "", markerFile: "", extraPath: "" },
      path: "/tmp/example-repo",
      base: reloaded,
      inspect: async () => ({ error: "unused" }),
      save: async (values, revision) => {
        saves.push([values, revision]);
        return false;
      },
    });
    expect(outcome).toEqual({ kind: "failed" });
    expect(saves).toEqual([
      [
        {
          repos: {
            "/tmp/example-repo": { mode: "profile", profile: "review", extraPath: [], label: "acme/api" },
            "/tmp/other": { mode: "profile", profile: "x", extraPath: [] },
          },
        },
        "r2",
      ],
    ]);
  });

  it("keys checks and gate results by the settings signature and refreshes after a change", async () => {
    const { settingsChanged, settingsQueryKey } = await import("../../client/query-keys");
    expect(settingsQueryKey("checks", "ws", "abc")).not.toEqual(settingsQueryKey("checks", "ws", "def"));
    expect(settingsQueryKey("gate", "ws", "abc")).not.toEqual(settingsQueryKey("checks", "ws", "abc"));
    expect(settingsChanged(undefined, "abc")).toBe(false);
    expect(settingsChanged("abc", "abc")).toBe(false);
    expect(settingsChanged("abc", "def")).toBe(true);
  });

  it("pages through the agent directory and finds the default recipient on its own", async () => {
    const { loadWorkspaceAgents } = await import("../../client/agents");
    const agent = (id: string, workspaceId = "ws-example", status = "idle") => ({
      agent: { id, workspaceId, title: id, provider: "claude", model: null, status, updatedAt: iso(0) },
    });
    const pages: Record<string, { entries: ReturnType<typeof agent>[]; pageInfo: { nextCursor: string | null } }> = {
      first: { entries: [agent("a"), agent("x", "ws-other")], pageInfo: { nextCursor: "second" } },
      second: { entries: [agent("b"), agent("c", "ws-example", "closed")], pageInfo: { nextCursor: null } },
    };
    const loaded = await loadWorkspaceAgents({
      workspaceId: "ws-example",
      defaultAgentId: "starter",
      fetchPage: async (cursor) => pages[cursor ?? "first"]!,
      fetchAgent: async (id) => agent(id).agent,
    });
    expect(loaded.agents.map((entry) => entry.id)).toEqual(["a", "b", "starter"]);
    expect(loaded.partial).toBe(false);
    await expect(
      loadWorkspaceAgents({ workspaceId: "ws-example", fetchPage: async () => Promise.reject(new Error("offline")) }),
    ).rejects.toThrow("offline");
  });

  it("lets every panel of a workspace observe a focus request, each once", async () => {
    const { pendingRunFocus, requestRunFocus, FOCUS_REQUEST_TTL_MS } = await import("../../client/store");
    requestRunFocus("ws-focus", "run-7", 1_000);
    const explorer = pendingRunFocus("ws-focus", 0, 1_500);
    const tab = pendingRunFocus("ws-focus", 0, 1_600);
    expect(explorer?.runId).toBe("run-7");
    expect(tab?.runId).toBe("run-7");
    expect(pendingRunFocus("ws-focus", explorer!.seq, 1_700)).toBeUndefined();
    expect(pendingRunFocus("ws-focus", 0, 1_000 + FOCUS_REQUEST_TTL_MS + 1)).toBeUndefined();
    expect(pendingRunFocus("ws-elsewhere", 0, 1_500)).toBeUndefined();
  });

  it("prefers a session of the reviewer's model over a closer one whose model is unknown", async () => {
    // A session file without a model only competes once it settled or is final (see the tracker),
    // so by then a matching model is the stronger evidence.
    const { assignByStartTime } = await import("../../server/activity/link");
    const assigned = assignByStartTime(
      [{ key: "codex:a", agent: "codex", startedAtMs: 0, model: "model-a" }],
      [
        { id: "unknown-model", agent: "codex", startedAtMs: 100 },
        { id: "same-model", agent: "codex", startedAtMs: 2_000, model: "model-a" },
      ],
      { beforeMs: 1_500, afterMs: 3_000 },
    );
    expect(assigned.get("codex:a")).toBe("same-model");
  });
});

type RepoDraftInput = import("../../client/repo-draft").RepoDraft;

describe("review round 3 regressions", () => {
  it("reports a partial agent list when the directory has more pages, and still offers the default recipient", async () => {
    const { loadWorkspaceAgents, MAX_AGENT_PAGES } = await import("../../client/agents");
    let pages = 0;
    const loaded = await loadWorkspaceAgents({
      workspaceId: "ws-example",
      defaultAgentId: "starter",
      // Every page holds only other workspaces' agents and points to another page.
      fetchPage: async () => {
        pages += 1;
        return { entries: [{ agent: { id: `x${pages}`, workspaceId: "ws-other", title: null, provider: "codex", model: null, status: "idle", updatedAt: iso(0) } }], pageInfo: { nextCursor: `page-${pages}` } };
      },
      fetchAgent: async (id) => ({ id, workspaceId: "ws-example", title: "Starter", provider: "claude", model: null, status: "idle", updatedAt: iso(0) }),
    });
    expect(pages).toBe(MAX_AGENT_PAGES);
    expect(loaded.partial).toBe(true);
    expect(loaded.agents.map((agent) => agent.id)).toEqual(["starter"]);
  });

  it("bases the draft on the snapshot its Reload read, so a later change makes Save conflict without writing", async () => {
    const { reloadBase, submitRepoForm } = await import("../../client/settings-form");
    const { entireSettingsSchema } = await import("../../shared/settings");
    // A settings store with the daemon's rule: a write must name the current revision.
    let revision = 1;
    let values: unknown = { repos: { "/tmp/example-repo": { mode: "profile", profile: "review", extraPath: [] } } };
    const writes: unknown[] = [];
    const store = {
      read: async () => ({ status: "ready" as const, revision: `r${revision}`, values: structuredClone(values) }),
      write: async (next: unknown, expected: string) => {
        if (expected !== `r${revision}`) return false;
        writes.push(next);
        values = next;
        revision += 1;
        return true;
      },
      backgroundUpdate: (next: unknown) => {
        values = next;
        revision += 1;
      },
    };
    const parse = (raw: unknown) => entireSettingsSchema.parse(raw);
    const opened = await reloadBase(store.read, parse);
    if (!("base" in opened)) throw new Error("expected a base");
    expect(opened.base.revision).toBe("r1");

    // Another client changes the settings; the person reloads and gets r2.
    store.backgroundUpdate({ repos: { "/tmp/example-repo": { mode: "profile", profile: "review", extraPath: [] }, "/tmp/other": { mode: "profile", extraPath: [] } } });
    const reloaded = await reloadBase(store.read, parse);
    if (!("base" in reloaded)) throw new Error("expected a base");
    expect(reloaded.base.revision).toBe("r2");

    // After the reload, a background update adds a PATH entry: r3.
    const r3 = { repos: { "/tmp/example-repo": { mode: "profile", profile: "review", extraPath: ["/opt/tools/bin"] }, "/tmp/other": { mode: "profile", extraPath: [] } } };
    store.backgroundUpdate(r3);

    const outcome = await submitRepoForm({
      target: { kind: "edit", key: "/tmp/example-repo" },
      draft: { mode: "profile", profile: "quick", command: "", statusCommand: "", markerFile: "", extraPath: "" },
      path: "/tmp/example-repo",
      base: reloaded.base,
      inspect: async () => ({ error: "unused" }),
      save: (next, expected) => store.write(next, expected),
    });
    expect(outcome).toEqual({ kind: "failed" });
    expect(writes).toEqual([]);
    expect(values).toEqual(r3);
  });

  it("reports a reload that could not read the settings", async () => {
    const { reloadBase } = await import("../../client/settings-form");
    const parse = (raw: unknown) => raw as never;
    expect(await reloadBase(async () => ({ status: "invalid", revision: "r9", error: "Settings were saved by a newer plugin version" }), parse)).toEqual({
      error: "Settings were saved by a newer plugin version",
    });
    expect(await reloadBase(async () => Promise.reject(new Error("offline")), parse)).toEqual({ error: "offline" });
  });
});
