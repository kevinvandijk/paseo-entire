#!/usr/bin/env node
"use strict";
// Checks and file operations for the UI test scripts that shell code gets wrong easily. Every
// mutation is anchored to the canonical test home (see fake/harness.cjs: the target must lie
// under it and no path component below it may be a symlink). Every subcommand prints its answer
// or exits non-zero with a reason.
//
//   canonical <path>                       the absolute path with symlinks, "." and ".." resolved
//   inside <path> <base>                   succeeds when <path> is <base> or below it (canonically)
//   guard-home <home> --not-containing <paths...> --not-within <paths...>
//                                          fails when <home> is or contains one of the first paths,
//                                          or sits inside one of the second
//   marker-write <home>                    claims a new or empty folder as a test home
//   marker-check <home>                    succeeds when <home> carries this harness's marker for itself
//   safe-mkdir <root> <dir...>             creates folders under <root> (no symlinked components)
//   safe-copy <root> <source> <file> <mode>  copies a file to a checked path under <root>
//   safe-write <root> <file> <text> [mode] writes <text> to a checked path under <root>
//   safe-check <root> <path...>            fails unless every path is a checked path under <root>
//   remove-inside <root> <target>          deletes <target>, a checked path under <root>
//   proc-write <root> <file> <pid> <role>  records a process with its start time; fails when it cannot
//   proc-state <file>                      prints "alive <pid>", "gone" or "unknown"
//   proc-signal <file> <signal>            signals the recorded process after checking, right before,
//                                          that it is still the same one (exit 1 gone, 2 unknown)
//   daemon-pid <home>                      prints the test daemon's pid when its pid file matches a live process
//   listen <config.json>                   prints daemon.listen from a Paseo config
//   identity <port> <home>                 succeeds when 127.0.0.1:<port> is the daemon of <home>

const fs = require("node:fs");
const path = require("node:path");
const { HarnessRefusal, canonical, isInside, processStart, recordState, safeOps, writeRecord } = require("./fake/harness.cjs");

const MARKER = ".paseo-entire-ui-test";
const HARNESS = "paseo-entire-ui-test";

function fail(message) {
  process.stderr.write(`ui-test: ${message}\n`);
  process.exit(1);
}

function readMarker(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, MARKER), "utf8"));
  } catch {
    return undefined;
  }
}

/** Runs a file operation; a refused or failed one ends the helper with its reason. */
function checked(action) {
  try {
    return action();
  } catch (error) {
    fail(error instanceof HarnessRefusal ? `refusing: ${error.message}` : String(error && error.message ? error.message : error));
  }
}

function rootOf(arg) {
  if (!arg) fail("a root folder is required");
  const root = canonical(arg);
  if (root !== path.resolve(arg)) fail(`${arg} is not a canonical path`);
  return root;
}

const [command, ...args] = process.argv.slice(2);
switch (command) {
  case "canonical":
    console.log(canonical(args[0] ?? fail("canonical needs a path")));
    break;
  case "inside":
    if (!isInside(canonical(args[0] ?? ""), canonical(args[1] ?? "/nonexistent"))) fail(`${args[0]} is not inside ${args[1]}`);
    break;
  case "guard-home": {
    const home = canonical(args[0] ?? "");
    if (home === path.parse(home).root) fail("refusing the file system root as the test home");
    let mode = "";
    for (const entry of args.slice(1)) {
      if (entry === "--not-containing" || entry === "--not-within") {
        mode = entry;
        continue;
      }
      if (!entry) continue;
      const protectedPath = canonical(entry);
      if (isInside(protectedPath, home)) fail(`refusing ${home} as the test home: it is or contains ${protectedPath}`);
      if (mode === "--not-within" && isInside(home, protectedPath)) fail(`refusing ${home} as the test home: it is inside ${protectedPath}`);
    }
    break;
  }
  case "marker-write": {
    const home = canonical(args[0] ?? "");
    if (fs.existsSync(home)) {
      if (fs.lstatSync(home).isSymbolicLink() || !fs.statSync(home).isDirectory()) fail(`${home} is not a folder`);
      const marker = readMarker(home);
      if (marker && marker.harness === HARNESS && marker.home === home) break;
      if (fs.readdirSync(home).length > 0) fail(`${home} exists and is not a UI test home (no ${MARKER}); choose another PASEO_TEST_HOME`);
    } else {
      fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    }
    if (canonical(home) !== home) fail(`${home} is not a canonical path`);
    checked(() => safeOps(home).write(path.join(home, MARKER), `${JSON.stringify({ harness: HARNESS, home, createdAt: new Date().toISOString() })}\n`, { flag: "wx" }));
    break;
  }
  case "marker-check": {
    const home = canonical(args[0] ?? "");
    const marker = readMarker(home);
    if (!marker || marker.harness !== HARNESS || marker.home !== home) fail(`${home} is not a UI test home (missing or foreign ${MARKER}); run setup.sh`);
    if (fs.lstatSync(path.join(home, MARKER)).isSymbolicLink()) fail(`${home}/${MARKER} is a symlink`);
    break;
  }
  case "safe-mkdir": {
    const ops = safeOps(rootOf(args[0]));
    for (const dir of args.slice(1)) checked(() => ops.mkdir(dir));
    break;
  }
  case "safe-copy": {
    const [rootArg, source, file, mode] = args;
    checked(() => safeOps(rootOf(rootArg)).copy(source, file, Number.parseInt(mode ?? "644", 8)));
    break;
  }
  case "safe-write": {
    const [rootArg, file, text = "", mode] = args;
    const ops = safeOps(rootOf(rootArg));
    checked(() => {
      ops.write(file, text);
      if (mode) fs.chmodSync(ops.target(file), Number.parseInt(mode, 8));
    });
    break;
  }
  case "safe-check": {
    const ops = safeOps(rootOf(args[0]));
    for (const target of args.slice(1)) checked(() => ops.target(target));
    break;
  }
  case "remove-inside": {
    const [rootArg, target] = args;
    checked(() => safeOps(rootOf(rootArg)).remove(target ?? fail("remove-inside needs a target")));
    break;
  }
  case "proc-write": {
    const [rootArg, file, pid, role = "process"] = args;
    checked(() => writeRecord(rootOf(rootArg), file, Number(pid), role));
    break;
  }
  case "proc-state": {
    const state = recordState(args[0] ?? "");
    console.log(state.state === "alive" ? `alive ${state.pid}` : state.state);
    break;
  }
  case "proc-signal": {
    const [file, signal = "SIGTERM"] = args;
    const state = recordState(file ?? "");
    if (state.state === "gone") process.exit(1);
    if (state.state !== "alive") process.exit(2);
    try {
      process.kill(state.pid, signal.startsWith("SIG") ? signal : `SIG${signal}`);
      console.log(`signalled ${state.pid}`);
    } catch (error) {
      process.exit(error && error.code === "ESRCH" ? 1 : 2);
    }
    break;
  }
  case "daemon-pid": {
    const home = canonical(args[0] ?? "");
    let record;
    try {
      record = JSON.parse(fs.readFileSync(path.join(home, "paseo.pid"), "utf8"));
    } catch {
      process.exit(1);
    }
    const now = processStart(record?.pid);
    if (now.state !== "alive") process.exit(1);
    // `ps` prints the start to the second, here in UTC; the pid file has it in ISO.
    const startedMs = Date.parse(record?.startedAt ?? "");
    const psMs = Date.parse(`${now.start} UTC`);
    if (!Number.isFinite(startedMs) || !Number.isFinite(psMs) || Math.abs(startedMs - psMs) > 2_000) process.exit(1);
    console.log(record.pid);
    break;
  }
  case "listen": {
    try {
      const config = JSON.parse(fs.readFileSync(args[0] ?? "", "utf8"));
      const listen = config?.daemon?.listen;
      if (typeof listen !== "string") fail(`${args[0]} has no daemon.listen`);
      console.log(listen);
    } catch (error) {
      fail(`cannot read ${args[0]}: ${error.message}`);
    }
    break;
  }
  case "identity": {
    const [port, homeArg] = args;
    if (!/^\d+$/.test(port ?? "") || port === "6767") fail(`refusing port ${port}`);
    const home = canonical(homeArg ?? "");
    let expected;
    try {
      expected = fs.readFileSync(path.join(home, "server-id"), "utf8").trim();
    } catch {
      fail(`${home} has no server-id yet`);
    }
    fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(5_000) })
      .then((response) => response.json())
      .then((status) => {
        if (status?.serverId !== expected) fail(`127.0.0.1:${port} is server ${status?.serverId ?? "unknown"}, not the test daemon ${expected}`);
      })
      .catch((error) => fail(`cannot reach 127.0.0.1:${port}: ${error.message}`));
    break;
  }
  default:
    fail(`unknown helper command ${command ?? ""}`);
}
