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
//   marker-check <home> [--removing-ok]    succeeds when <home> carries this harness's marker for itself
//                                          and no removal of it has begun; with --removing-ok, also
//                                          during one, printing "owned" or "removing"
//   marker-mark-removing <home>            marks the test home's marker "removal in progress"
//   remove-home <home>                     deletes a test home marked for removal: everything but its
//                                          marker and start lock first, then the lock, the marker last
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
//   proc-release <root> <file> <pid>       removes the claim only while it is still <pid>'s
//   proc-remove-stale <root> <file>        removes the record only while it is still of a gone process
//   pidfile-check <home>                   fails when <home>/paseo.pid exists but is not a regular file
//                                          with a single link (a symlink, a hard link, a folder)
//   daemon-signal <home> <port> <signal>   signals the test daemon only when daemon-state verifies it
//                                          as running, rechecking its start right before (exit 1
//                                          stopped, 2 unknown)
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

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const {
  HarnessRefusal,
  canonical,
  claimRecord,
  readOwnedFile,
  releaseRecord,
  removeStaleRecord,
  isInside,
  safeTarget,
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

/** The test home's server id, read only from a regular single-link file in it. */
function expectedServerId(home) {
  const read = readOwnedFile(home, path.join(home, "server-id"));
  if (read.reason) return { reason: read.reason };
  return { id: read.missing ? undefined : read.text.trim() || undefined };
}

/** What 127.0.0.1:<port> answers at /api/status: { serverId }, { refused } or { reason }. */
async function askListener(port) {
  const where = `127.0.0.1:${port}`;
  try {
    // The signal bounds the whole exchange, the body included. A redirect is not an answer from
    // the configured listener: it fails, and so is a reason, never "refused".
    const response = await fetch(`http://${where}/api/status`, { signal: AbortSignal.timeout(3_000), redirect: "error" });
    const status = JSON.parse(await response.text());
    const serverId = status && typeof status === "object" ? status.serverId : undefined;
    if (typeof serverId !== "string" || !serverId) return { reason: `${where} answered without a server id` };
    return { serverId };
  } catch (error) {
    const code = error && error.cause && error.cause.code;
    if (code === "ECONNREFUSED") return { refused: true };
    if (error instanceof SyntaxError) return { reason: `${where} answered with something that is not JSON` };
    return { reason: `cannot check ${where} (${code || (error && error.name) || "no answer"})` };
  }
}

/** Pids with a socket listening on 127.0.0.1:<port>, from /proc (Linux without lsof). */
function procListenerPids(port) {
  const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
  const inodes = new Set();
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let text;
    try {
      text = fs.readFileSync(table, "utf8");
    } catch {
      continue;
    }
    for (const line of text.split("\n").slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10 || columns[3] !== "0A") continue;
      const [address, localPort] = columns[1].split(":");
      if (localPort !== hexPort) continue;
      if (address !== "0100007F" && address !== "0000000000000000FFFF00000100007F") continue;
      inodes.add(columns[9]);
    }
  }
  if (inodes.size === 0) return { pids: [] };
  const pids = [];
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    let fds;
    try {
      fds = fs.readdirSync(`/proc/${entry}/fd`);
    } catch {
      continue;
    }
    for (const fd of fds) {
      let link;
      try {
        link = fs.readlinkSync(`/proc/${entry}/fd/${fd}`);
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(link);
      if (match && inodes.has(match[1])) {
        pids.push(Number(entry));
        break;
      }
    }
  }
  // A listening socket no visible process holds: not something this check can vouch for.
  return pids.length > 0 ? { pids } : { reason: `cannot tell which process listens on 127.0.0.1:${port}` };
}

/** Pids listening on 127.0.0.1:<port>: { pids } (empty when none), or { reason } when unknown. */
function listenerPids(port) {
  for (const lsof of ["/usr/sbin/lsof", "/usr/bin/lsof"]) {
    if (!fs.existsSync(lsof)) continue;
    const result = spawnSync(lsof, ["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-t"], {
      encoding: "utf8",
      env: { PATH: "/usr/sbin:/usr/bin:/bin", LC_ALL: "C" },
      timeout: 5_000,
    });
    if (!result || result.error || result.signal) return { reason: "lsof could not check the listener" };
    const pids = String(result.stdout || "")
      .trim()
      .split(/\s+/)
      .filter((value) => /^\d+$/.test(value))
      .map(Number);
    if (result.status === 0 && pids.length > 0) return { pids };
    if (result.status === 1 && pids.length === 0) return { pids: [] };
    return { reason: "lsof could not check the listener" };
  }
  if (process.platform === "linux") return procListenerPids(port);
  return { reason: "no way to tell which process listens (lsof is missing)" };
}

/** The parent pid of `pid`, or undefined. */
function parentPid(pid) {
  const result = spawnSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], {
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C" },
    timeout: 5_000,
  });
  if (!result || result.error || result.signal || result.status !== 0) return undefined;
  const value = String(result.stdout || "").trim();
  return /^\d+$/.test(value) ? Number(value) : undefined;
}

/**
 * Proof that `pid` is the test daemon: whatever listens on 127.0.0.1:<port> is that process or its
 * child (Paseo's supervisor writes the pid file; its worker listens), and answers with the test
 * home's server id. Returns true, or why it is not proven.
 */
async function confirmIdentity(pid, port, expected) {
  if (!expected) return "the test home has no server id to confirm it with";
  const listening = listenerPids(port);
  if (listening.reason) return listening.reason;
  if (listening.pids.length === 0) return `nothing listens on 127.0.0.1:${port}`;
  for (const listener of listening.pids) {
    if (listener !== pid && parentPid(listener) !== pid) {
      return `127.0.0.1:${port} is held by process ${listener}, which is neither ${pid} nor its child`;
    }
  }
  const answer = await askListener(port);
  if (answer.serverId !== expected) return `127.0.0.1:${port} does not answer as this test daemon`;
  return true;
}

/**
 * Whether anything answers on the configured listener as the test home's daemon, when no live
 * daemon process backs the pid file. Counts toward "stopped" only: a refused connection, or an
 * answer naming another server id. Everything else is "unknown".
 */
async function probeTestDaemon(port, expected) {
  const where = `127.0.0.1:${port}`;
  const answer = await askListener(port);
  if (answer.refused) return "stopped";
  if (answer.reason) return `unknown ${answer.reason}`;
  if (!expected) return `unknown ${where} answers as server ${answer.serverId}, and the test home has no server id to compare with`;
  if (answer.serverId === expected) return `unknown ${where} answers as this test daemon, but its pid file does not match a live process`;
  return "stopped";
}

/**
 * The test daemon's state, verified: { text: "running <pid>", pid, start }, { text: "stopped" } or
 * { text: "unknown <reason>" }. Only a verified state lets stop and remove go on.
 *
 * - The pid file is read only as a regular file with one link directly in the canonical test
 *   home, never through a symlink: a link to another home's pid file (the regular daemon's) is
 *   unknown. Its own listener and server id, when it names them, must be this test home's.
 * - Its time is when the daemon took its pid lock, after it started. A process with that pid that
 *   started later (to the second `ps` gives) cannot have taken it: the pid was reused.
 * - Running needs proof on top: the listener on the test port is that process or its child, and
 *   answers with this test home's server id. Without it the state is unknown, never running.
 */
async function verifyDaemon(home, port) {
  const requested = normalizePort(port);
  if (!requested || requested === 6767) return { text: `unknown no valid test daemon port to check (${port ?? "none"})` };
  const pidFile = path.join(home, "paseo.pid");
  const read = readOwnedFile(home, pidFile);
  if (read.reason) return { text: `unknown ${read.reason}` };
  let record;
  if (!read.missing) {
    try {
      record = JSON.parse(read.text);
    } catch {
      return { text: `unknown ${pidFile} is not valid JSON` };
    }
    if (!record || !Number.isInteger(record.pid) || record.pid <= 0) return { text: `unknown ${pidFile} has no valid pid` };
  }
  const listener = configuredListener(home);
  if (listener.reason) return { text: `unknown ${listener.reason}` };
  if (listener.port !== requested) {
    return { text: `unknown the test home is configured for 127.0.0.1:${listener.port}, but port ${requested} was requested` };
  }
  const server = expectedServerId(home);
  if (server.reason) return { text: `unknown ${server.reason}` };
  if (record) {
    if (record.listen !== undefined && record.listen !== `127.0.0.1:${requested}`) {
      return { text: `unknown ${pidFile} names the listener ${JSON.stringify(record.listen)}, not 127.0.0.1:${requested}` };
    }
    if (record.serverId !== undefined && record.serverId !== server.id) {
      return { text: `unknown ${pidFile} names server ${JSON.stringify(record.serverId)}, not this test home's` };
    }
    const now = processStart(record.pid);
    if (now.state === "unknown") return { text: `unknown ps could not check process ${record.pid} from ${pidFile}` };
    if (now.state === "alive") {
      const lockedMs = Date.parse(record.startedAt ?? "");
      const psMs = Date.parse(`${now.start} UTC`);
      if (!Number.isFinite(lockedMs) || !Number.isFinite(psMs)) {
        return { text: `unknown cannot compare the start time of process ${record.pid} with ${pidFile}` };
      }
      if (psMs <= lockedMs) {
        const identity = await confirmIdentity(record.pid, requested, server.id);
        if (identity === true) return { text: `running ${record.pid}`, pid: record.pid, start: now.start };
        return { text: `unknown process ${record.pid} from ${pidFile} is alive, but ${identity}` };
      }
      // Started after the lock was taken: another process has that pid now.
    }
  }
  // No live daemon behind the pid file: nothing may answer on the configured listener as it either.
  return { text: await probeTestDaemon(requested, server.id) };
}

async function daemonState(home, port) {
  return (await verifyDaemon(home, port)).text;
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
    if (args[1] === "--removing-ok") {
      console.log(marker.removing === true ? "removing" : "owned");
      break;
    }
    // Once a removal has begun, nothing but remove.sh uses the home.
    if (marker.removing === true) fail(`a removal of ${home} has not finished; run scripts/ui-test/remove.sh --yes to finish it`);
    break;
  }
  case "marker-mark-removing": {
    const home = rootOf(args[0]);
    const marker = readMarker(home);
    if (!marker || marker.harness !== HARNESS || marker.home !== home) fail(`${home} is not a UI test home`);
    checked(() => safeOps(home).write(path.join(home, MARKER), `${JSON.stringify({ ...marker, removing: true })}\n`));
    break;
  }
  case "remove-home": {
    // Everything but the marker and the start lock first, then the lock, the marker last: a
    // removal that stops part way leaves a home that is still recognizably owned (and marked for
    // removal), so running remove.sh again finishes it.
    const home = rootOf(args[0]);
    const marker = readMarker(home);
    if (!marker || marker.harness !== HARNESS || marker.home !== home || marker.removing !== true) {
      fail(`refusing: ${home} is not a UI test home marked for removal`);
    }
    const ops = safeOps(home);
    const run = path.join(home, "run");
    const lock = path.join(run, "start.lock.json");
    checked(() => {
      // The daemon's pid file first: the daemon was verified stopped before the removal began.
      ops.remove(path.join(home, "paseo.pid"));
      for (const name of fs.readdirSync(home)) if (name !== MARKER && name !== "run") ops.remove(path.join(home, name));
      if (fs.existsSync(run)) for (const name of fs.readdirSync(run)) if (name !== "start.lock.json") ops.remove(path.join(run, name));
      ops.remove(lock);
      ops.remove(run);
      ops.remove(path.join(home, MARKER));
      fs.rmdirSync(home);
    });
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
  case "proc-release": {
    const [rootArg, file, pid] = args;
    console.log(checked(() => releaseRecord(rootOf(rootArg), file ?? fail("proc-release needs a file"), Number(pid))) ? "released" : "kept");
    break;
  }
  case "proc-remove-stale": {
    const [rootArg, file] = args;
    const root = rootOf(rootArg);
    let text;
    try {
      text = fs.readFileSync(file ?? fail("proc-remove-stale needs a file"), "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") break;
      fail(`cannot read ${file}`);
    }
    if (recordState(file, root).state !== "gone") break;
    console.log(checked(() => removeStaleRecord(root, file, text)) ? "removed" : "kept");
    break;
  }
  case "pidfile-check": {
    const home = canonical(args[0] ?? "");
    const read = readOwnedFile(home, path.join(home, "paseo.pid"));
    if (read.reason) fail(`refusing: ${read.reason}`);
    break;
  }
  case "daemon-signal": {
    const [homeArg, portArg, signal = "SIGTERM"] = args;
    verifyDaemon(canonical(homeArg ?? ""), portArg).then(
      (verified) => {
        if (verified.text === "stopped") process.exit(1);
        if (verified.pid === undefined) {
          process.stderr.write(`ui-test: ${verified.text}\n`);
          process.exit(2);
        }
        // The verified process, once more right before the signal: same pid, same start.
        const again = processStart(verified.pid);
        if (again.state !== "alive" || again.start !== verified.start) process.exit(2);
        try {
          process.kill(verified.pid, signal.startsWith("SIG") ? signal : `SIG${signal}`);
          console.log(`signalled ${verified.pid}`);
        } catch (error) {
          process.exit(error && error.code === "ESRCH" ? 1 : 2);
        }
      },
      () => process.exit(2),
    );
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
    const server = expectedServerId(home);
    if (server.reason) fail(`refusing: ${server.reason}`);
    const expected = server.id;
    if (!expected) fail(`${home} has no server-id yet`);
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
