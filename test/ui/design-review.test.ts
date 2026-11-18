import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { endWithin, startWithin } from "../../client/format";
import { reviewerLines } from "../../client/run-view";
import { rowReviewerLine } from "../../client/timeline-view";
import { buildFindingsMessage } from "../../server/findings";
import { applyObservedProcesses, applyOutput, markReviewersFinished, settleReviewerTimes } from "../../server/engine/run-model";
import { ReviewOutputParser } from "../../server/engine/output";
import { projectRun } from "../../server/timeline";
import { displayBase, judgeSummaryText, splitJudgeLine } from "../../shared/review-format";
import { pollIntervalMs } from "../../client/run-view";
import { startFromAgent } from "../../client/start-review";
import { lastRunStart, subscribeRunStarts } from "../../client/store";
import { REVIEW_STDOUT } from "../fixtures/entire";
import { T0, doneRun, iso, reviewer, run } from "./fixtures";

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const entry = path.join(directory, name);
    return statSync(entry).isDirectory() ? sourceFiles(entry) : /\.tsx?$/.test(name) ? [entry] : [];
  });
}

describe("design review: dialogs on phones", () => {
  it("opens every plugin dialog through the UI kit's Dialog, which provides the kit again inside it", () => {
    // On phones Paseo renders Modal content outside the plugin's tree; a bare Modal crashed there.
    const root = path.resolve(__dirname, "../..");
    const offenders = [...sourceFiles(path.join(root, "client")), path.join(root, "index.client.tsx")]
      .filter((file) => !file.endsWith(path.join("client", "ui-kit.tsx")))
      .filter((file) => /\bModal\b/.test(readFileSync(file, "utf8").replace(/\/\/.*$|\/\*[\s\S]*?\*\//gm, "")))
      .map((file) => path.relative(root, file));
    expect(offenders).toEqual([]);
    const kit = readFileSync(path.join(root, "client", "ui-kit.tsx"), "utf8");
    expect(kit).toMatch(/<Modal\.Content[^>]*>\s*<UiProvider value=\{ui\}>/);
  });
});

describe("design review: reviewer durations stop when reviewers end", () => {
  it("gives a reviewer settled from Entire's counts an end time", () => {
    const state = run({ reviewers: [reviewer({ status: "running", startedAt: iso(0), endedAt: undefined })] });
    const parser = new ReviewOutputParser();
    for (const line of REVIEW_STDOUT) parser.stdout(line);
    applyOutput(state, parser, iso(90_000));
    const settled = state.reviewers.find((entry) => entry.status === "succeeded" && entry.startedAt === iso(0));
    expect(settled?.endedAt).toBe(iso(90_000));
  });

  it("keeps an earlier end and leaves running reviewers open", () => {
    const state = run({
      reviewers: [
        reviewer({ key: "a", status: "failed", startedAt: iso(0), endedAt: iso(30_000) }),
        reviewer({ key: "b", status: "running", startedAt: iso(0), endedAt: undefined }),
        reviewer({ key: "c", status: "cancelled", startedAt: iso(0), endedAt: undefined }),
      ],
    });
    settleReviewerTimes(state, iso(60_000));
    expect(state.reviewers.map((entry) => entry.endedAt)).toEqual([iso(30_000), undefined, iso(60_000)]);
  });

  it("never counts a reviewer past the run's end in the panel or the timeline row", () => {
    expect(endWithin(undefined, iso(50_000))).toBe(iso(50_000));
    expect(endWithin(iso(70_000), iso(50_000))).toBe(iso(50_000));
    expect(endWithin(iso(30_000), iso(50_000))).toBe(iso(30_000));
    expect(endWithin(iso(30_000), undefined)).toBe(iso(30_000));

    const finished = doneRun({
      endedAt: iso(50_000),
      reviewers: [reviewer({ status: "succeeded", verdict: "approve", startedAt: iso(0), endedAt: undefined, inManifest: true })],
    });
    // An hour later the duration still ends with the run.
    const [line] = reviewerLines(finished, T0 + 3_600_000);
    expect(line?.text).toMatch(/50s$/);
    const row = rowReviewerLine({ label: "Claude Code · m", state: "failed", startedAt: iso(0) }, "done", T0 + 3_600_000, iso(50_000));
    expect(row.text).toBe("Failed · 0:50");
  });
});

describe("design review: stopped reviewers", () => {
  it("marks reviewers still running at Stop as stopped, and ones that finished before as finished", () => {
    const state = run({
      phase: "stopping",
      reviewers: [
        reviewer({ key: "done-before", status: "finished", startedAt: iso(0), endedAt: iso(10_000) }),
        reviewer({ key: "still-running", status: "running", startedAt: iso(0), endedAt: undefined }),
      ],
    });
    markReviewersFinished(state, iso(26_000), { stopped: true });
    expect(state.reviewers.map((entry) => [entry.key, entry.status, entry.endedAt])).toEqual([
      ["done-before", "finished", iso(10_000)],
      ["still-running", "stopped", iso(26_000)],
    ]);

    const lines = reviewerLines({ ...state, phase: "stopped", endedAt: iso(26_000) }, T0 + 60_000);
    expect(lines.map((line) => [line.state, line.status.kind, line.text])).toEqual([
      ["finished", "check", "Finished · 10s"],
      ["stopped", "stop", "Stopped · 26s"],
    ]);
    expect(rowReviewerLine({ label: "Codex · m", state: "stopped", startedAt: iso(0), endedAt: iso(26_000) }, "stopped", T0 + 60_000).text).toBe(
      "Stopped · 0:26",
    );
  });

  it("keeps marking reviewers finished when the review ends on its own", () => {
    const state = run({ reviewers: [reviewer({ status: "running", startedAt: iso(0), endedAt: undefined })] });
    markReviewersFinished(state, iso(40_000));
    expect(state.reviewers[0]).toMatchObject({ status: "finished", endedAt: iso(40_000) });
  });
});

describe("design review: the judge's summary without Entire's verdict prefix", () => {
  it("drops the leading verdict and capitalizes the summary", () => {
    expect(judgeSummaryText("approve — both reviewers approve; one low finding.")).toBe("Both reviewers approve; one low finding.");
    expect(judgeSummaryText("approve with nits — small change.\nSee the parser.")).toBe("Small change.\nSee the parser.");
    expect(judgeSummaryText("approve")).toBe("");
    expect(judgeSummaryText("The change is fine.")).toBe("The change is fine.");
  });

  it("shows only the summary in the timeline row and the findings message", () => {
    const finished = doneRun({ judgeSummary: "approve — both reviewers approve." });
    expect(projectRun(finished, iso(120_000)).verdict?.summary).toBe("Both reviewers approve.");
    const text = buildFindingsMessage({
      run: finished,
      detail: { reviewerOutputs: {}, judgeText: "approve — both reviewers approve.", changedPaths: [] },
      repoLabel: "acme/api",
      formatTime: () => "Mar 4, 10:00 AM",
    });
    expect(text).toContain("Judge (Claude Code · claude-model-judge): Both reviewers approve.");
    expect(text).not.toContain("approve —");
  });
});

describe("verification round 2", () => {
  it("strips only a known verdict before the judge's dash and keeps other text intact", () => {
    expect(judgeSummaryText("The parser handles empty input — but crashes on null.")).toBe(
      "The parser handles empty input — but crashes on null.",
    );
    expect(judgeSummaryText("request-changes — fix the null case.")).toBe("Fix the null case.");
    expect(judgeSummaryText("Approved — looks good.")).toBe("Looks good.");
    expect(judgeSummaryText("approve-with-nits")).toBe("");
    expect(splitJudgeLine("Mostly fine — one nit")).toEqual({ summary: "Mostly fine — one nit" });
  });

  it("marks reviewers that were running at Stop as stopped, even when their process vanished while stopping", () => {
    const state = run({
      phase: "reviewing",
      reviewers: [
        reviewer({ key: "done-before", status: "finished", pid: 4101, startedAt: iso(0), endedAt: iso(10_000) }),
        reviewer({ key: "killed", status: "running", pid: 4102, startedAt: iso(0), endedAt: undefined }),
        reviewer({ key: "still-there", status: "running", pid: 4103, startedAt: iso(0), endedAt: undefined }),
      ],
    });
    // Stop is requested: these reviewers were running then.
    const runningAtStop = new Set(state.reviewers.filter((entry) => entry.status === "running").map((entry) => entry.key));
    // While stopping, one process is gone: it is marked finished for now.
    applyObservedProcesses(state, { reviewers: [{ pid: 4103, startedAtMs: T0, agent: "claude-code", model: "claude-model-a", descendantPids: [4103] }] }, iso(20_000));
    expect(state.reviewers.find((entry) => entry.key === "killed")?.status).toBe("finished");
    markReviewersFinished(state, iso(22_000), { stopped: true, runningAtStop });
    expect(state.reviewers.map((entry) => [entry.key, entry.status, entry.endedAt])).toEqual([
      ["done-before", "finished", iso(10_000)],
      ["killed", "stopped", iso(20_000)],
      ["still-there", "stopped", iso(22_000)],
    ]);
  });

  it("never starts a reviewer's duration before the run's start", () => {
    expect(startWithin(iso(-1_000), iso(0))).toBe(iso(0));
    expect(startWithin(iso(2_000), iso(0))).toBe(iso(2_000));
    expect(startWithin(undefined, iso(0))).toBeUndefined();
    // ps start times are whole seconds: the reviewer seems to start a second before the run.
    const stopped = run({
      phase: "stopped",
      startedAt: iso(0),
      endedAt: iso(16_000),
      reviewers: [reviewer({ status: "stopped", startedAt: iso(-1_000), endedAt: iso(16_000) })],
    });
    expect(reviewerLines(stopped, T0 + 60_000)[0]?.text).toBe("Stopped · 16s");
    expect(rowReviewerLine({ label: "Codex · m", state: "stopped", startedAt: iso(-1_000), endedAt: iso(16_000) }, "stopped", T0 + 60_000, iso(16_000), iso(0)).text).toBe(
      "Stopped · 0:16",
    );
  });
});

describe("real run findings", () => {
  it("shortens only a commit SHA as the base and shows refs in full", () => {
    expect(displayBase("0123456789abcdef0123456789abcdef01234567")).toBe("0123456");
    expect(displayBase("abc1234")).toBe("abc1234");
    expect(displayBase("DEADBEEF")).toBe("DEADBEE");
    expect(displayBase("origin/main")).toBe("origin/main");
    expect(displayBase("origin/trial/entire-review")).toBe("origin/trial/entire-review");
    const long = `origin/${"very-long-branch-name-".repeat(3)}`;
    expect(displayBase(long)).toHaveLength(40);
    expect(displayBase(long).endsWith("…")).toBe(true);
  });

  it("strips a verdict before a colon or dash in any casing and spacing, and keeps other text", () => {
    // The phrasing of a real Entire run.
    expect(
      judgeSummaryText(
        "Approve with nits: the change only adds a comment, and its examples are correct; the only issue is that the JS copy was not updated to match.",
      ),
    ).toBe("The change only adds a comment, and its examples are correct; the only issue is that the JS copy was not updated to match.");
    expect(judgeSummaryText("approve-with-nits: tidy up the comment.")).toBe("Tidy up the comment.");
    expect(judgeSummaryText("REQUEST CHANGES — the limiter resets on every request.")).toBe("The limiter resets on every request.");
    expect(judgeSummaryText("Request-changes - fix the null case.")).toBe("Fix the null case.");
    expect(judgeSummaryText("approve with nits:no space after the colon")).toBe("No space after the colon");
    expect(judgeSummaryText("Comment – a question about naming.")).toBe("A question about naming.");
    // Ordinary text stays intact.
    expect(judgeSummaryText("The parser handles empty input — but crashes on null.")).toBe("The parser handles empty input — but crashes on null.");
    expect(judgeSummaryText("Note: the parser was rewritten.")).toBe("Note: the parser was rewritten.");
    expect(judgeSummaryText("Approve the limiter change only after the test lands.")).toBe("Approve the limiter change only after the test lands.");
    expect(splitJudgeLine("approve-with-nits")).toEqual({ verdict: "approve-with-nits" });
  });

  it("tells the workspace's panels when a review starts from an agent, so they refetch and poll quickly", async () => {
    const seen: string[] = [];
    const unsubscribe = subscribeRunStarts(() => seen.push("start"));
    const calls: string[] = [];
    const context = {
      workspace: { id: "ws-start-test" },
      agent: { id: "agent-1" },
      openPanel: () => calls.push("open"),
      rpc: async (contract: { name: string }) => {
        calls.push(contract.name);
        return contract.name.includes("checks") ? { ok: true, checks: [] } : { ok: true, run: {}, timelineRow: "appended" };
      },
    };
    expect(lastRunStart("ws-start-test")).toBeUndefined();
    await startFromAgent(context as never);
    unsubscribe();
    expect(seen).toEqual(["start"]);
    expect(lastRunStart("ws-start-test")).toBeTypeOf("number");
    expect(calls).not.toContain("open");

    // A refused start tells no one.
    const refused = { ...context, workspace: { id: "ws-refused" }, rpc: async (contract: { name: string }) => (contract.name.includes("checks") ? { ok: true, checks: [] } : { ok: false, error: { code: "run_active", message: "busy" } }) };
    await expect(startFromAgent(refused as never)).rejects.toThrow(/already running/);
    expect(lastRunStart("ws-refused")).toBeUndefined();

    // The boost polls at the active rate; idle polling stays slow.
    expect(pollIntervalMs([], true)).toBe(2_000);
    expect(pollIntervalMs([], false)).toBe(10_000);
  });
});
