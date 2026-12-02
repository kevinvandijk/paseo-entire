#!/usr/bin/env node
"use strict";
// A fake `entire` CLI for the UI test harness. setup.sh installs it as <test home>/fake/bin/entire;
// it is only ever configured in the test daemon. It answers the commands the plugin runs and
// plays a scripted `entire review` shaped like Entire CLI 0.13: a header, silence while
// reviewer processes run, every reviewer section at once, the counts line, the judge, the
// verdict and a findings handle. Reviewers and the judge are short-lived fake processes named
// `claude` and `codex` (see agent.cjs), so the plugin sees the same process tree as a real run.
//
// It runs only from a verified test home and reviews only checkouts under its fixtures folder
// (see harness.cjs); anywhere else it refuses before writing anything.
//
// The mode comes from $FAKE_REVIEW_MODE, else <test home>/fake/mode, else "success":
//   success     two reviewers and a judge, a few seconds each
//   fail        the Codex reviewer fails
//   unrecorded  the Codex reviewer runs but is missing from Entire's manifest
//   slow        about a minute of reviewing and half a minute of judging
//   hang        reviewers never finish, to test Stop (every fake exits after 15 minutes)
//   crash       the review fails before Entire has a result (a failed run)

const { spawn, execFileSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const FAKE_DIR = path.dirname(path.dirname(fs.realpathSync(__filename)));
const { harnessContext, gitEnv } = require(path.join(FAKE_DIR, "lib", "harness.cjs"));
const harness = harnessContext(__filename);
const MAX_LIFETIME_MS = 15 * 60 * 1000;

function readMode() {
  if (process.env.FAKE_REVIEW_MODE) return process.env.FAKE_REVIEW_MODE.trim();
  try {
    return fs.readFileSync(path.join(FAKE_DIR, "mode"), "utf8").trim() || "success";
  } catch {
    return "success";
  }
}

const REVIEWER_A = { slot: "claude-code:model-a", agent: "claude-code", program: "claude", model: "model-a" };
const REVIEWER_B = { slot: "codex:model-b", agent: "codex", program: "codex", model: "model-b" };
const JUDGE = { program: "claude", model: "model-c", label: "Claude Code · model-c" };

const TEXT_A = [
  "**Verdict:** approve with nits. The parser change does what the branch says.",
  "",
  "- [medium] src/parser.ts:42: an empty input returns undefined instead of an empty list",
  "- [low] src/parser.ts:12: the error message could name the field",
];
const TEXT_B = [
  "I'll check the parser against the stated intent.",
  "- [low] test/parser.test.ts:8: no test for a trailing separator",
  "approve — Only small things left.",
];

const SCENARIOS = {
  success: { reviewers: [{ ...REVIEWER_A, ms: 7000, text: TEXT_A }, { ...REVIEWER_B, ms: 9000, text: TEXT_B }], judgeMs: 4000 },
  fail: {
    reviewers: [{ ...REVIEWER_A, ms: 7000, text: TEXT_A }, { ...REVIEWER_B, ms: 3000, exitCode: 1, text: ["error: the model request failed (fake)"] }],
    judgeMs: 4000,
  },
  unrecorded: {
    reviewers: [{ ...REVIEWER_A, ms: 7000, text: TEXT_A }, { ...REVIEWER_B, ms: 8000, text: TEXT_B, unrecorded: true }],
    judgeMs: 4000,
  },
  slow: { reviewers: [{ ...REVIEWER_A, ms: 50000, text: TEXT_A }, { ...REVIEWER_B, ms: 65000, text: TEXT_B }], judgeMs: 30000 },
  hang: { reviewers: [{ ...REVIEWER_A, ms: MAX_LIFETIME_MS, text: TEXT_A }, { ...REVIEWER_B, ms: MAX_LIFETIME_MS, text: TEXT_B }], judgeMs: 4000 },
};

const STATUS_JSON = { enabled: true, agents: ["Claude Code", "Codex"], active_sessions: [], hooks_outdated: [], codex_hooks: { state: "ok" } };

function git(args, cwd) {
  try {
    return execFileSync("git", args, { cwd, env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return "";
  }
}

function stampOf(ms) {
  return new Date(ms).toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function out(lines) {
  process.stdout.write(lines.map((line) => `${line}\n`).join(""));
}

async function review(mode) {
  const scenario = SCENARIOS[mode] ?? SCENARIOS.success;
  const cwd = harness.checkout(process.cwd());
  const commonDir = harness.checkout(path.resolve(cwd, git(["rev-parse", "--git-common-dir"], cwd) || ".git"));
  harness.register("entire review");
  const head = git(["rev-parse", "HEAD"], cwd) || "0".repeat(40);
  const branch = git(["rev-parse", "--abbrev-ref", "HEAD"], cwd) || "HEAD";
  const startedMs = Date.now();
  const reviewSession = crypto.randomUUID();
  const children = new Set();

  const stopAll = (signal) => {
    for (const child of children) child.kill(signal);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      stopAll("SIGTERM");
      process.exit(130);
    });
  }
  setTimeout(() => {
    stopAll("SIGTERM");
    process.exit(124);
  }, MAX_LIFETIME_MS).unref();

  out([`Reviewing ${branch} vs ${head}: 1 commit, 2 files changed, 0 uncommitted`]);
  if (mode === "crash") {
    // Ends before any reviewer result: the plugin shows the run as failed, with this output.
    await sleep(2_000);
    process.stderr.write("error: the review agents could not be started (fake crash)\n");
    process.exit(1);
  }
  if (mode === "success") process.stderr.write("Note: review_profiles.fake.task is configured but not applied: it did not come from .entire/settings.local.json or clone-local preferences.\n");

  const run = (program, args, env) =>
    new Promise((resolve) => {
      const child = spawn(path.join(FAKE_DIR, "agents", program), args, {
        cwd,
        env: { ...process.env, ...env, ENTIRE_REVIEW_SESSION: "1" },
        stdio: ["ignore", "ignore", "ignore"],
      });
      children.add(child);
      // A program that cannot start (missing, not executable) fails like a reviewer that exits
      // 127; the others keep running to their end and are waited for, so none is left behind.
      child.once("error", () => {
        children.delete(child);
        resolve(127);
      });
      child.once("exit", (code) => {
        children.delete(child);
        resolve(code ?? 1);
      });
    });

  const results = await Promise.all(
    scenario.reviewers.map(async (reviewer) => {
      const sessionId = crypto.randomUUID();
      const args =
        reviewer.program === "codex"
          ? ["exec", "--json", "--model", reviewer.model, "-"]
          : ["-p", "--output-format", "stream-json", "--model", reviewer.model];
      const code = await run(reviewer.program, args, {
        FAKE_AGENT_MS: String(reviewer.ms),
        FAKE_AGENT_EXIT: String(reviewer.exitCode ?? 0),
        FAKE_AGENT_SESSION: sessionId,
        FAKE_AGENT_RECORD: reviewer.unrecorded ? "0" : "1",
        FAKE_COMMON_DIR: commonDir,
        FAKE_HEAD: head,
        FAKE_BRANCH: branch,
      });
      return { reviewer, sessionId, status: code === 0 ? "succeeded" : "failed" };
    }),
  );

  const lines = [];
  for (const { reviewer } of results) {
    lines.push(`# ${reviewer.slot}  (${reviewer.agent}, model ${reviewer.model}) review`, "", ...reviewer.text);
  }
  const succeeded = results.filter((result) => result.status === "succeeded").length;
  const failed = results.length - succeeded;
  lines.push(`${results.length} agent(s) done — ${succeeded} succeeded, ${failed} failed, 0 cancelled`);
  lines.push(`Generating final report with ${JUDGE.label}...`);
  out(lines);

  const judgeCode = await run(JUDGE.program, ["--print", "--strict-mcp-config", "--setting-sources", "", "--model", JUDGE.model], {
    FAKE_AGENT_MS: String(scenario.judgeMs),
    FAKE_AGENT_ROLE: "judge",
  });
  // A judge that failed gives no verdict and no manifest, like Entire.
  if (judgeCode !== 0) {
    process.stderr.write(`fake entire: the judge exited with code ${judgeCode}\n`);
    process.exit(1);
  }
  // Entire writes its report for a while after the judge ends; long enough that the plugin's
  // process polling (every second) sees the judge gone while the review still runs.
  await sleep(2_000);

  const verdict =
    failed > 0
      ? "approve — The Claude review approves with one medium finding; the Codex review failed."
      : "approve — Both reviewers approve; one medium and two low findings.";
  const stamp = stampOf(startedMs);
  writeManifest(commonDir, stamp, reviewSession, {
    version: 1,
    worktree_path: cwd,
    created_at: new Date().toISOString(),
    starting_sha: head,
    sources: results
      .filter((result) => !result.reviewer.unrecorded)
      .map((result) => ({
        session_id: result.sessionId,
        agent: result.reviewer.agent,
        label: `${result.reviewer.slot}  (${result.reviewer.agent}, model ${result.reviewer.model})`,
        status: result.status,
        output: result.reviewer.text.join("\n"),
      })),
    aggregate_output: verdict,
  });
  await sleep(200);
  out([verdict, "Review complete.", "", "Browse findings:", `  entire review --findings '${stamp}'`]);
}

function writeManifest(commonDir, stamp, sessionId, manifest) {
  const directory = path.join(harness.checkout(commonDir), "entire-review", "manifests");
  harness.write(path.join(directory, `${stamp}-${sessionId}.json`), JSON.stringify(manifest, null, 2));
}

async function main() {
  const args = process.argv.slice(2);
  const [command, ...rest] = args;
  if (command === "version" || command === "--version") {
    out(["Entire CLI 0.13.2 (fake)", "Go version: go1.0"]);
  } else if (command === "status") {
    if (rest.includes("--json")) out([JSON.stringify(STATUS_JSON)]);
    else out(["● Enabled · fake", "  Agents · Claude Code, Codex"]);
  } else if (command === "session" && rest[0] === "list") {
    out(["[]"]);
  } else if (command === "review" && rest.includes("--list")) {
    out(["Profiles:", "  fake", "    reviewers: claude-code · model-a, codex · model-b", "    judge:      Claude Code · model-c", "", "Run one with `entire review <name>`."]);
  } else if (command === "review" && rest.includes("--findings")) {
    out(["Findings (fake):", "- [medium] src/parser.ts:42: an empty input returns undefined instead of an empty list"]);
  } else if (command === "review") {
    await review(readMode());
  } else {
    process.stderr.write(`fake entire: unsupported command: ${args.join(" ")}\n`);
    process.exit(2);
  }
}

main().catch((error) => {
  process.stderr.write(`fake entire: ${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});
