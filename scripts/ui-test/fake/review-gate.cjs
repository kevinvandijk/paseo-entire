#!/usr/bin/env node
"use strict";
// A fake review gate for the UI test harness, installed as <test home>/fake/bin/review-gate.
//   review-gate run      runs the fake `entire review` installed next to it (never the real
//                        Entire CLI), with a round marker <git dir>/review-gate/lock while it runs
//   review-gate status   prints the gate's state as JSON
// State lives in <git dir>/review-gate/ of the scratch repository.

const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

function gitDir() {
  const dir = execFileSync("git", ["rev-parse", "--git-dir"], { encoding: "utf8" }).trim();
  return path.resolve(process.cwd(), dir);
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
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(lockFile, String(process.pid));
  const child = spawn(path.join(path.dirname(fs.realpathSync(__filename)), "entire"), ["review"], { stdio: "inherit" });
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
