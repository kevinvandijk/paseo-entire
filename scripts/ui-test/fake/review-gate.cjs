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
const { harnessContext, gitEnv } = require(path.join(FAKE_DIR, "lib", "harness.cjs"));
const harness = harnessContext(__filename);
const cwd = harness.checkout(process.cwd());

function gitDir() {
  const dir = execFileSync("git", ["rev-parse", "--git-dir"], { cwd, env: gitEnv(), encoding: "utf8" }).trim();
  return harness.checkout(path.resolve(cwd, dir));
}

const directory = harness.writable(path.join(gitDir(), "review-gate"));
const stateFile = path.join(directory, "state.json");
const lockFile = path.join(directory, "lock");

function readState() {
  try {
    return JSON.parse(fs.readFileSync(stateFile, "utf8"));
  } catch {
    return { rounds: 0 };
  }
}

const [command] = process.argv.slice(2);
if (command === "status") {
  const state = readState();
  process.stdout.write(
    `${JSON.stringify({
      gate: "review-gate (fake)",
      state: fs.existsSync(lockFile) ? "round running" : state.rounds === 0 ? "no rounds yet" : state.passed ? "passed" : "blocked",
      rounds: state.rounds,
      open_findings: state.passed ? 0 : 1,
      last_round: state.finishedAt ?? null,
      checks: { tests: "passed", lint: "passed", review: state.passed ? "approved" : "changes requested" },
    })}\n`,
  );
} else if (command === "run") {
  harness.register("review-gate run");
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid));
  const child = spawn(path.join(FAKE_DIR, "bin", "entire"), ["review"], { cwd, stdio: "inherit" });
  const finish = (code) => {
    fs.rmSync(lockFile, { force: true });
    const state = readState();
    fs.writeFileSync(stateFile, JSON.stringify({ rounds: (state.rounds ?? 0) + 1, passed: code === 0, finishedAt: new Date().toISOString() }));
    process.exit(code);
  };
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    process.on(signal, () => {
      child.kill("SIGTERM");
    });
  }
  child.on("exit", (code, signal) => finish(code ?? (signal ? 130 : 1)));
} else {
  process.stderr.write("usage: review-gate run | status\n");
  process.exit(2);
}
