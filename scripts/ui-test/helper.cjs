#!/usr/bin/env node
"use strict";
// Checks for the UI test scripts that shell code gets wrong easily: canonical paths, the test
// home's ownership marker, process identity (pid plus start time), the daemon's listen address
// and its server identity. Every subcommand prints its answer or exits non-zero with a reason.
//
//   canonical <path>                 the absolute path with symlinks, "." and ".." resolved
//   inside <path> <base>             succeeds when <path> is <base> or below it (canonically)
//   guard-home <home> --not-containing <paths...> --not-within <paths...>
//                                    fails when <home> is or contains one of the first paths, or
//                                    sits inside one of the second
//   marker-write <home>              claims an empty or new folder as a test home
//   marker-check <home>              succeeds when <home> carries this harness's marker for itself
//   lstart <pid>                     the process's start time as `ps -o lstart=` prints it
//   proc-write <file> <pid> <role>   records an owned process with its start time
//   proc-alive <file>                prints the pid when the recorded process still runs
//   daemon-pid <home>                prints the test daemon's pid when its pid file matches a live process
//   listen <config.json>             prints daemon.listen from a Paseo config
//   identity <port> <home>           succeeds when 127.0.0.1:<port> is the daemon of <home>

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MARKER = ".paseo-entire-ui-test";
const HARNESS = "paseo-entire-ui-test";

function fail(message) {
  process.stderr.write(`ui-test: ${message}\n`);
  process.exit(1);
}

/** Resolves symlinks of the longest existing prefix; the rest is appended as written. */
function canonical(input) {
  let current = path.resolve(input);
  const rest = [];
  for (;;) {
    try {
      current = fs.realpathSync(current);
      break;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) break;
      rest.unshift(path.basename(current));
      current = parent;
    }
  }
  return path.join(current, ...rest);
}

function isInside(child, base) {
  const relative = path.relative(base, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function lstart(pid) {
  if (!/^\d+$/.test(String(pid))) return "";
  try {
    return execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
}

function readMarker(home) {
  try {
    return JSON.parse(fs.readFileSync(path.join(home, MARKER), "utf8"));
  } catch {
    return undefined;
  }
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
      const entries = fs.readdirSync(home);
      const marker = readMarker(home);
      if (marker && marker.harness === HARNESS && marker.home === home) break;
      if (entries.length > 0) fail(`${home} exists and is not a UI test home (no ${MARKER}); choose another PASEO_TEST_HOME`);
    }
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(home, MARKER), `${JSON.stringify({ harness: HARNESS, home, createdAt: new Date().toISOString() })}\n`, { flag: "wx" });
    break;
  }
  case "marker-check": {
    const home = canonical(args[0] ?? "");
    const marker = readMarker(home);
    if (!marker || marker.harness !== HARNESS || marker.home !== home) fail(`${home} is not a UI test home (missing or foreign ${MARKER}); run setup.sh`);
    break;
  }
  case "lstart":
    console.log(lstart(args[0]));
    break;
  case "proc-write": {
    const [file, pid, role = "process"] = args;
    const start = lstart(pid);
    if (!file || !start) fail(`cannot record process ${pid}`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify({ pid: Number(pid), lstart: start, role })}\n`);
    break;
  }
  case "proc-alive": {
    let record;
    try {
      record = JSON.parse(fs.readFileSync(args[0] ?? "", "utf8"));
    } catch {
      process.exit(1);
    }
    if (record && Number.isInteger(record.pid) && record.lstart && lstart(record.pid) === record.lstart) console.log(record.pid);
    else process.exit(1);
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
    const start = lstart(record?.pid);
    // `ps` prints the start in local time to the second; the pid file has it in ISO.
    const startedMs = Date.parse(record?.startedAt ?? "");
    const psMs = Date.parse(start);
    if (!start || !Number.isFinite(startedMs) || !Number.isFinite(psMs) || Math.abs(startedMs - psMs) > 2_000) process.exit(1);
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
