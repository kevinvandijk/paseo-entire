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
//   proc-claim <root> <file> <pid> <role>  records it exclusively (a lock): prints "claimed" or "held",
//                                          fails while another live or uncheckable process holds it
//   proc-state <root> <file>               prints "alive <pid>", "gone" or "unknown"; a record that is
//                                          not a checked path under <root> is "unknown"
//   proc-signal <root> <file> <signal>     signals the recorded process after checking, right before,
//                                          that it is still the same one (exit 1 gone, 2 unknown)
//   proc-scan <root> <dir> [--clean]       one "<alive <pid>|gone|unknown> <file>" line per record; exits
//                                          2 with "failed <reason>" when <dir> cannot be listed. With
//                                          --clean, records of processes that are gone are deleted
//   json-has <field=value...>              reads a JSON array on stdin: exit 0 when an entry has every
//                                          field equal to its value, 1 when none does, 2 when unreadable
//   json-pick <out> <field=value...>       the same, printing <out> of every matching entry (exit 0
//                                          with no output when none matches)
//   daemon-state <home> <port>             prints "running <pid>", "stopped" or "unknown <reason>"
//   listen <config.json>                   prints daemon.listen from a Paseo config
//   identity <port> <home>                 succeeds when 127.0.0.1:<port> is the daemon of <home>

const fs = require("node:fs");
const path = require("node:path");
const {
  HarnessRefusal,
  canonical,
  claimRecord,
  isInside,
  normalizePort,
  processStart,
  recordState,
  safeOps,
  scanRecords,
  writeRecord,
} = require("./fake/harness.cjs");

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

/**
 * The listener the test home's config names, as { host, port }, or a reason it cannot be used.
 * The harness writes `127.0.0.1:<port>`; anything else is not a configuration it can verify.
 */
function configuredListener(home) {
  const file = path.join(home, "config.json");
  let config;
  try {
    config = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { reason: `cannot read the listen address from ${file} (${(error && error.code) || "invalid JSON"})` };
  }
  const listen = config && config.daemon && config.daemon.listen;
  const match = typeof listen === "string" ? /^127\.0\.0\.1:(\d+)$/.exec(listen.trim()) : null;
  const port = match ? normalizePort(match[1]) : undefined;
  if (!port) return { reason: `${file} does not name a 127.0.0.1 listener (${JSON.stringify(listen)})` };
  return { host: "127.0.0.1", port };
}

/**
 * Whether anything answers on the test home's configured listener as its daemon. Counts toward
 * "stopped" only: a refused connection, or an answer naming another server id. Everything else is
 * "unknown": an answer naming this daemon, an answer that cannot be read (malformed JSON, no
 * server id, a body that times out), a test home without a readable server id when something
 * answers, or a connection that fails in another way.
 */
async function probeTestDaemon(home, requestedPort) {
  const requested = normalizePort(requestedPort);
  if (!requested || requested === 6767) return `unknown no valid test daemon port to check (${requestedPort ?? "none"})`;
  const listener = configuredListener(home);
  if (listener.reason) return `unknown ${listener.reason}`;
  if (listener.port !== requested) {
    return `unknown the test home is configured for 127.0.0.1:${listener.port}, but port ${requested} was requested`;
  }
  let expected;
  try {
    expected = fs.readFileSync(path.join(home, "server-id"), "utf8").trim() || undefined;
  } catch (error) {
    if (!error || error.code !== "ENOENT") return `unknown cannot read ${path.join(home, "server-id")}`;
  }
  const where = `127.0.0.1:${listener.port}`;
  let status;
  try {
    // The signal bounds the whole exchange, the body included.
    // A redirect is not an answer from the configured listener: it fails, and so is unknown.
    const response = await fetch(`http://${where}/api/status`, { signal: AbortSignal.timeout(3_000), redirect: "error" });
    status = JSON.parse(await response.text());
  } catch (error) {
    const code = error && error.cause && error.cause.code;
    if (code === "ECONNREFUSED") return "stopped";
    if (error instanceof SyntaxError) return `unknown ${where} answered with something that is not JSON`;
    return `unknown cannot check ${where} (${code || (error && error.name) || "no answer"})`;
  }
  const serverId = status && typeof status === "object" ? status.serverId : undefined;
  if (typeof serverId !== "string" || !serverId) return `unknown ${where} answered without a server id`;
  if (!expected) return `unknown ${where} answers as server ${serverId}, and the test home has no server id to compare with`;
  if (serverId === expected) return `unknown ${where} answers as this test daemon, but its pid file does not match a live process`;
  return "stopped";
}

/**
 * The test daemon's state, verified: "running <pid>", "stopped" or "unknown <reason>". Only a
 * verified state lets stop and remove go on; whatever cannot be checked (an unreadable pid file,
 * a ps that fails or hangs, start times that cannot be compared, a listener that cannot be
 * verified) is unknown.
 */
async function daemonState(home, port) {
  const pidFile = path.join(home, "paseo.pid");
  let raw;
  try {
    raw = fs.readFileSync(pidFile, "utf8");
  } catch (error) {
    if (!error || error.code !== "ENOENT") return `unknown cannot read ${pidFile} (${(error && error.code) || "error"})`;
  }
  if (raw !== undefined) {
    let record;
    try {
      record = JSON.parse(raw);
    } catch {
      return `unknown ${pidFile} is not valid JSON`;
    }
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return `unknown ${pidFile} has no valid pid`;
    const now = processStart(record.pid);
    if (now.state === "unknown") return `unknown ps could not check process ${record.pid} from ${pidFile}`;
    if (now.state === "alive") {
      // The pid file's time is when the daemon took its pid lock, some time after it started.
      // A process with that pid that started no later than that is the one that wrote it: a pid
      // is only reused after its process ended, so a reused pid has a later start. `ps` prints
      // the start to the second (here in UTC); the slack covers that and the clocks' rounding.
      const lockedMs = Date.parse(record.startedAt ?? "");
      const psMs = Date.parse(`${now.start} UTC`);
      if (!Number.isFinite(lockedMs) || !Number.isFinite(psMs)) {
        return `unknown cannot compare the start time of process ${record.pid} with ${pidFile}`;
      }
      if (psMs <= lockedMs + 2_000) return `running ${record.pid}`;
      // Another process has that pid now: the recorded daemon is gone.
    }
  }
  // No live daemon behind the pid file: nothing may answer on the configured listener as it either.
  return probeTestDaemon(home, port);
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
    checked(() => ops.write(file, text, mode ? { mode: Number.parseInt(mode, 8) } : {}));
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
  case "proc-claim": {
    const [rootArg, file, pid, role = "process"] = args;
    console.log(checked(() => claimRecord(rootOf(rootArg), file ?? fail("proc-claim needs a file"), Number(pid), role)));
    break;
  }
  case "proc-state": {
    const [rootArg, file] = args;
    const state = recordState(file ?? "", rootOf(rootArg));
    console.log(state.state === "alive" ? `alive ${state.pid}` : state.state);
    break;
  }
  case "proc-scan": {
    const [rootArg, dir, flag] = args;
    const scan = scanRecords(rootOf(rootArg), dir ?? fail("proc-scan needs a folder"), { clean: flag === "--clean" });
    if (scan.failed) {
      console.log(`failed ${scan.failed}`);
      process.exit(2);
    }
    for (const record of scan.records) {
      console.log(record.state === "alive" ? `alive ${record.pid} ${record.file}` : `${record.state} ${record.file}`);
    }
    break;
  }
  case "json-has":
  case "json-pick": {
    const out = command === "json-pick" ? args[0] : undefined;
    const pairs = command === "json-pick" ? args.slice(1) : args;
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => (input += chunk));
    process.stdin.on("end", () => {
      let entries;
      try {
        entries = JSON.parse(input);
      } catch {
        process.exit(2);
      }
      if (!Array.isArray(entries)) process.exit(2);
      const wanted = pairs.map((pair) => {
        const at = pair.indexOf("=");
        if (at <= 0) fail(`${command} needs field=value, not ${pair}`);
        return [pair.slice(0, at), pair.slice(at + 1)];
      });
      // Exact comparison of each field: no pattern, so a path with [ ] or . matches only itself.
      const matches = entries.filter((entry) => entry && typeof entry === "object" && wanted.every(([field, value]) => entry[field] === value));
      if (out === undefined) process.exit(matches.length > 0 ? 0 : 1);
      for (const entry of matches) if (typeof entry[out] === "string") console.log(entry[out]);
    });
    break;
  }
  case "proc-signal": {
    const [rootArg, file, signal = "SIGTERM"] = args;
    const state = recordState(file ?? "", rootOf(rootArg));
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
  case "daemon-state": {
    daemonState(canonical(args[0] ?? ""), args[1]).then(
      (state) => console.log(state),
      (error) => console.log(`unknown ${error && error.message ? error.message : String(error)}`),
    );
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
    const [portArg, homeArg] = args;
    const port = normalizePort(portArg);
    if (!port || port === 6767) fail(`refusing port ${portArg}`);
    const home = canonical(homeArg ?? "");
    let expected;
    try {
      expected = fs.readFileSync(path.join(home, "server-id"), "utf8").trim();
    } catch {
      fail(`${home} has no server-id yet`);
    }
    fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(5_000), redirect: "error" })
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
