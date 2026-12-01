#!/usr/bin/env node
"use strict";
// A fake review gate for the UI test harness, installed as <test home>/fake/bin/review-gate.
//   review-gate run      runs the fake `entire review` installed next to it (never the real
//                        Entire CLI), with a round marker <git dir>/review-gate/lock while it runs
//   review-gate status   prints the gate's state as JSON
// State lives in <git dir>/review-gate/ of the scratch repository. Like the other fakes it runs
// only from a verified test home, on checkouts under its fixtures folder (see harness.cjs).

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const FAKE_DIR = path.dirname(path.dirname(fs.realpathSync(__filename)));
const { harnessContext, gitEnv, processStart } = require(path.join(FAKE_DIR, "lib", "harness.cjs"));
const harness = harnessContext(__filename);
const cwd = harness.checkout(process.cwd());

function gitDir() {
  const dir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd, env: gitEnv(), encoding: "utf8" }).trim();
  return harness.checkout(path.resolve(cwd, dir));
}

const directory = path.join(gitDir(), "review-gate");
const stateFile = path.join(directory, "state.json");
const lockFile = path.join(directory, "lock");

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return { rounds: 0 };
  }
}

/**
 * Takes the round marker for this run, created exclusively: a second run while one is going is
 * refused instead of replacing the first one's marker. A marker left by a run that is gone is
 * replaced.
 */
function claimRound() {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (harness.create(lockFile, String(process.pid))) return true;
    let holder;
    try {
      holder = Number(fs.readFileSync(lockFile, "utf8").trim());
    } catch {
      continue;
    }
    if (!Number.isInteger(holder) || holder <= 0 || processStart(holder).state !== "gone") return false;
    harness.remove(lockFile);
  }
  return false;
}

const [command] = process.argv.slice(2);
if (command === "status") {
  const state = readState();
  const rounds = state.rounds ?? 0;
  // Before the first round there is no result: nothing open, nothing reviewed yet.
  const result = rounds === 0 ? undefined : state.passed;
  process.stdout.write(
    `${JSON.stringify({
      gate: "review-gate (fake)",
      state: fs.existsSync(lockFile) ? "round running" : result === undefined ? "no rounds yet" : result ? "passed" : "blocked",
      rounds,
      open_findings: result === false ? 1 : 0,
      last_round: state.finishedAt ?? null,
      checks: { tests: "passed", lint: "passed", review: result === undefined ? "not run" : result ? "approved" : "changes requested" },
    })}\n`,
  );
} else if (command === "run") {
  harness.register("review-gate run");
  if (!claimRound()) {
    process.stderr.write("review-gate: a round is already running in this checkout\n");
    process.exit(1);
  }
  const child = spawn(path.join(FAKE_DIR, "bin", "entire"), ["review"], { cwd, stdio: "inherit" });
  let finished = false;
  const finish = (code) => {
    if (finished) return;
    finished = true;
    // The new result is in place before the marker goes, so status never shows the previous
    // round's result as this one's. Only this run's own marker is removed.
    const state = readState();
    harness.write(stateFile, JSON.stringify({ rounds: (state.rounds ?? 0) + 1, passed: code === 0, finishedAt: new Date().toISOString() }));
    try {
      if (fs.readFileSync(lockFile, "utf8").trim() === String(process.pid)) harness.remove(lockFile);
    } catch {
      // Already gone.
    }
    process.exit(code);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      child.kill("SIGTERM");
    });
  }
  // A fake Entire that cannot start ends the round as failed, marker cleared.
  child.once("error", () => finish(127));
  child.once("exit", (code, signal) => finish(code ?? (signal ? 130 : 1)));
} else {
  process.stderr.write("usage: review-gate run | status\n");
  process.exit(2);
}
