"use strict";
// Guards for the UI test harness, installed as <test home>/fake/lib/harness.cjs for the fakes and
// used by scripts/ui-test/helper.cjs and driver.mjs as well.
//
// Every file the harness creates, changes or deletes is anchored to the canonical test home: the
// target must lie under it (as written, no ".." escapes), and no existing path component below
// the test home, the target included, may be a symlink. The check runs right before each write.
// A fake also runs only from a verified test home (one with the harness's ownership marker naming
// itself) and acts only on checkouts under its fixtures folder. Anything else is refused.

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MARKER = ".paseo-entire-ui-test";
const HARNESS = "paseo-entire-ui-test";

class HarnessRefusal extends Error {}

/** A claim held by another live process, one that cannot be checked, or a pending stale removal. */
class ClaimRefusal extends HarnessRefusal {}

/** Like realpath, for paths that may not exist yet: resolves the longest existing prefix. */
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

/**
 * Whether `relative` (from path.relative) climbs out of its base: ".." as a whole first component,
 * or an absolute path. A child named "..cache" is inside.
 */
function escapes(relative) {
  return relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

function isInside(child, base) {
  return !escapes(path.relative(base, child));
}

/**
 * The absolute target, after checking that it lies under the canonical `root` and that no
 * existing component from the root down to the target is a symlink. Throws HarnessRefusal.
 */
function safeTarget(root, target) {
  const base = fs.realpathSync(root);
  if (base !== path.resolve(root)) throw new HarnessRefusal(`${root} is not a canonical path`);
  const absolute = path.resolve(target);
  const relative = path.relative(base, absolute);
  if (escapes(relative)) throw new HarnessRefusal(`${absolute} is outside ${base}`);
  let current = base;
  for (const part of relative === "" ? [] : relative.split(path.sep)) {
    current = path.join(current, part);
    let stats;
    try {
      stats = fs.lstatSync(current);
    } catch (error) {
      if (error && error.code === "ENOENT") break;
      throw new HarnessRefusal(`cannot check ${current}: ${error.message}`);
    }
    if (stats.isSymbolicLink()) throw new HarnessRefusal(`${current} is a symlink`);
  }
  return absolute;
}

/**
 * Replaces `destination` with a new file that `fill(temporary)` writes: a temporary file in the
 * same folder, renamed over it. The destination's old inode is never written, so a hard link to
 * a file outside the test home is not changed through it.
 */
function replaceFile(root, destination, fill, mode) {
  const temporary = safeTarget(root, path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`));
  try {
    fill(temporary);
    if (mode !== undefined) fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, safeTarget(root, destination));
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Writing, appending, creating and deleting, each checked with safeTarget right before. Writes
 * replace the file (see replaceFile) or create it exclusively (`flag: "wx"`); an append refuses
 * a file with more than one link, since appending writes into its inode.
 */
function safeOps(root) {
  return {
    target: (target) => safeTarget(root, target),
    mkdir(dir) {
      fs.mkdirSync(safeTarget(root, dir), { recursive: true });
      safeTarget(root, dir);
    },
    /** `options.flag: "wx"` creates the file and fails when it exists; `options.mode` sets its mode. */
    write(file, data, options = {}) {
      this.mkdir(path.dirname(file));
      const destination = safeTarget(root, file);
      if (options.flag === "wx") {
        // Published complete or not at all: the whole file is written privately first, then
        // linked into place, which fails when the destination exists (no partial claim is ever
        // left behind by a failed write).
        const temporary = safeTarget(root, path.join(path.dirname(destination), `.${path.basename(destination)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`));
        try {
          fs.writeFileSync(temporary, data, { flag: "wx", ...(options.mode !== undefined ? { mode: options.mode } : {}) });
          fs.linkSync(temporary, safeTarget(root, destination));
        } finally {
          fs.rmSync(temporary, { force: true });
        }
        return;
      }
      replaceFile(root, destination, (temporary) => fs.writeFileSync(temporary, data, { flag: "wx" }), options.mode);
    },
    append(file, data) {
      this.mkdir(path.dirname(file));
      const destination = safeTarget(root, file);
      let stats;
      try {
        stats = fs.lstatSync(destination);
      } catch (error) {
        if (!error || error.code !== "ENOENT") throw error;
      }
      if (stats && stats.nlink > 1) throw new HarnessRefusal(`${destination} has other links; not appending to it`);
      fs.appendFileSync(destination, data);
    },
    remove(target) {
      const checked = safeTarget(root, target);
      if (checked === path.resolve(root)) throw new HarnessRefusal(`refusing to delete ${checked} itself`);
      fs.rmSync(checked, { recursive: true, force: true });
    },
    copy(source, file, mode) {
      this.mkdir(path.dirname(file));
      replaceFile(root, safeTarget(root, file), (temporary) => fs.copyFileSync(source, temporary, fs.constants.COPYFILE_EXCL), mode);
    },
  };
}

/**
 * A process's start time as `ps` prints it, in a fixed locale and time zone so the text does not
 * change between runs. `alive` with the start when ps exits 0 with a start and nothing on stderr;
 * `gone` only for ps's clean "no such process" (exit 1, no output at all); `unknown` for anything
 * else: an error or timeout, any stderr, or another exit status. `run` is spawnSync (tests pass
 * their own).
 */
function processStart(pid, run = spawnSync) {
  if (!/^\d+$/.test(String(pid))) return { state: "unknown" };
  const result = run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" },
    // A ps that hangs is an answer we cannot use: unknown.
    timeout: 5_000,
    killSignal: "SIGKILL",
  });
  if (!result || result.error || result.signal) return { state: "unknown" };
  const out = String(result.stdout || "").trim();
  const err = String(result.stderr || "").trim();
  if (err) return { state: "unknown" };
  if (result.status === 0 && out) return { state: "alive", start: out };
  if (result.status === 1 && !out) return { state: "gone" };
  return { state: "unknown" };
}

/** A TCP port from text: digits only, leading zeros dropped, 1 to 65535. Otherwise undefined. */
function normalizePort(value) {
  const text = String(value ?? "").trim();
  if (!/^\d{1,10}$/.test(text)) return undefined;
  const port = Number.parseInt(text, 10);
  return port >= 1 && port <= 65535 ? port : undefined;
}

/**
 * A file read only when it is a regular file with one link at a checked path under `root`,
 * opened without following a symlink and without blocking (a FIFO there must not hang the
 * check; its type is refused right after the open). { missing } when it does not exist, { text }
 * when read, { reason } otherwise.
 */
function readOwnedFile(root, file) {
  let fd;
  try {
    safeTarget(root, file);
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (error) {
    if (error && error.code === "ENOENT") return { missing: true };
    return { reason: `${file} cannot be opened safely (${(error && error.code) || (error && error.message) || error})` };
  }
  try {
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.nlink !== 1) return { reason: `${file} is not a regular file with a single link` };
    return { text: fs.readFileSync(fd, "utf8") };
  } catch (error) {
    return { reason: `cannot read ${file} (${(error && error.code) || error})` };
  } finally {
    fs.closeSync(fd);
  }
}

/** The state of a record's text: `alive`, `gone` (the process ended, or its pid was reused) or `unknown`. */
function stateOfRecordText(text) {
  let record;
  try {
    record = JSON.parse(text);
  } catch {
    return { state: "unknown" };
  }
  if (!record || !Number.isInteger(record.pid) || typeof record.lstart !== "string" || !record.lstart) return { state: "unknown" };
  const now = processStart(record.pid);
  if (now.state === "unknown") return { state: "unknown", pid: record.pid };
  if (now.state === "gone" || now.start !== record.lstart) return { state: "gone", pid: record.pid };
  return { state: "alive", pid: record.pid, lstart: record.lstart };
}

/**
 * A recorded process: `alive` (same pid, same start), `gone`, or `unknown`. With `root`, the
 * record must be a checked path under it (no symlinked components): a record reached through a
 * link may belong to another test home, so it is `unknown`, never signalled.
 */
function recordState(file, root) {
  if (root !== undefined) {
    try {
      safeTarget(root, file);
    } catch {
      return { state: "unknown" };
    }
  }
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    return { state: error && error.code === "ENOENT" ? "gone" : "unknown" };
  }
  return stateOfRecordText(text);
}

/**
 * Records the process `pid` with its start time. Throws when the start time cannot be read.
 * `exclusive`: fails when the record exists (see claimRecord).
 */
function writeRecord(root, file, pid, role, { exclusive = false } = {}) {
  const now = processStart(pid);
  if (now.state !== "alive") throw new HarnessRefusal(`cannot read the start time of process ${pid}`);
  safeOps(root).write(file, `${JSON.stringify({ pid, lstart: now.start, role })}\n`, exclusive ? { flag: "wx" } : {});
}

/**
 * Removes the record at `file` only while it still holds `text`, the record of a process that is
 * gone. A guard named after that record, created exclusively, lets one process do it: others that
 * found the same stale record skip it, and a record written there meanwhile (a new claim, a reused
 * pid's record) is never removed. Returns true when the file no longer holds the stale record.
 * `hooks` lets tests interleave other claims at the points that matter.
 */
function removeStaleRecord(root, file, text, hooks = {}) {
  const guard = `${file}.reclaim-${crypto.createHash("sha256").update(text).digest("hex").slice(0, 16)}`;
  try {
    safeOps(root).write(guard, `${process.pid}\n`, { flag: "wx" });
  } catch (error) {
    if (error && error.code === "EEXIST") return false;
    throw error;
  }
  try {
    if (hooks.guarded) hooks.guarded();
    let current;
    try {
      current = fs.readFileSync(safeTarget(root, file), "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return true;
      throw error;
    }
    if (current !== text) return false;
    fs.rmSync(safeTarget(root, file));
    return true;
  } finally {
    fs.rmSync(safeTarget(root, guard), { force: true });
  }
}

/**
 * Claims `file` for process `pid`: creates the record exclusively, so of two claims at once only
 * one succeeds. A record whose process is gone is removed through removeStaleRecord (never a
 * claim made meanwhile) and the claim tried again; a live or unknown one is refused. Returns
 * "claimed", or "held" when `pid` already holds it. Throws ClaimRefusal when it cannot claim.
 */
function claimRecord(root, file, pid, role, hooks = {}) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      writeRecord(root, file, pid, role, { exclusive: true });
      return "claimed";
    } catch (error) {
      if (!error || error.code !== "EEXIST") throw error;
    }
    let text;
    try {
      text = fs.readFileSync(safeTarget(root, file), "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      throw error;
    }
    const holder = stateOfRecordText(text);
    if (holder.state === "alive" && holder.pid === pid) return "held";
    if (holder.state === "alive") throw new ClaimRefusal(`held by process ${holder.pid} (${file})`);
    if (holder.state === "unknown") throw new ClaimRefusal(`cannot check the process recorded in ${file}`);
    if (hooks.judgedStale) hooks.judgedStale();
    removeStaleRecord(root, file, text, hooks);
  }
  throw new ClaimRefusal(`another process is claiming ${file}, or a removal of its stale record did not finish (${file}.reclaim-*)`);
}

/**
 * Releases a claim: removes `file` only while it is still the record of `pid`, this same process
 * (pid and start time). A record someone else holds now is left alone.
 */
function releaseRecord(root, file, pid) {
  let text;
  try {
    text = fs.readFileSync(safeTarget(root, file), "utf8");
  } catch {
    return false;
  }
  const holder = stateOfRecordText(text);
  if (holder.state !== "alive" || holder.pid !== pid) return false;
  safeOps(root).remove(file);
  return true;
}

/**
 * The process records in `dir` (under `root`), each { state, pid, file }. A folder that cannot be
 * listed (other than missing) gives { failed }; so does a folder reached through a symlink. With
 * `clean`, records of processes that are gone are deleted.
 */
function scanRecords(root, dir, { clean = false } = {}) {
  let names;
  try {
    safeTarget(root, dir);
    names = fs.readdirSync(dir);
  } catch (error) {
    if (error && error.code === "ENOENT") return { records: [] };
    return { failed: `cannot list ${dir}: ${error && error.message ? error.message : error}` };
  }
  const records = [];
  for (const name of names.filter((entry) => entry.endsWith(".json")).sort()) {
    const file = path.join(dir, name);
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") continue;
      records.push({ state: "unknown", file });
      continue;
    }
    const state = stateOfRecordText(text);
    if (state.state === "gone" && clean) {
      try {
        // Only that stale record: a record a reused pid wrote there meanwhile stays.
        if (removeStaleRecord(root, file, text)) continue;
      } catch {
        // Reported below.
      }
      const now = recordState(file, root);
      records.push({ state: now.state === "gone" ? "unknown" : now.state, ...(now.pid !== undefined ? { pid: now.pid } : {}), file });
      continue;
    }
    records.push({ state: state.state, ...(state.pid !== undefined ? { pid: state.pid } : {}), file });
  }
  return { records };
}

function refuse(message) {
  process.stderr.write(`fake: ${message}\n`);
  process.exit(3);
}

/**
 * The verified harness context for a fake installed at <test home>/fake/<bin|agents>/<name>.
 * Exits when the test home has no marker for itself.
 */
function harnessContext(fakeFile) {
  const fakeDir = path.dirname(path.dirname(fs.realpathSync(fakeFile)));
  const testHome = path.dirname(fakeDir);
  let marker;
  try {
    marker = JSON.parse(fs.readFileSync(path.join(testHome, MARKER), "utf8"));
  } catch {
    refuse(`${testHome} is not a UI test home`);
  }
  if (marker.harness !== HARNESS || marker.home !== testHome) refuse(`${testHome} is not a UI test home`);
  const fixturesDir = path.join(testHome, "fixtures");
  const ops = safeOps(testHome);
  const guarded = (action) => {
    try {
      return action();
    } catch (error) {
      refuse(error instanceof HarnessRefusal ? `refusing: ${error.message}` : String(error && error.message ? error.message : error));
    }
  };

  return {
    testHome,
    fakeDir,
    fixturesDir,
    /** The canonical checkout, which must lie under the fixtures folder. */
    checkout(dir) {
      const resolved = canonical(dir);
      if (!isInside(resolved, fixturesDir) || resolved === fixturesDir) refuse(`${resolved} is not a scratch checkout of the test home`);
      return resolved;
    },
    /** A path this fake may write, checked against the test home (see safeTarget). */
    writable: (target) => guarded(() => ops.target(target)),
    mkdir: (dir) => guarded(() => ops.mkdir(dir)),
    write: (file, data, options) => guarded(() => ops.write(file, data, options)),
    /** Claims `file` for this process (see claimRecord): false when another process holds it. */
    claim(file, role) {
      try {
        claimRecord(testHome, file, process.pid, role);
        return true;
      } catch (error) {
        if (error instanceof ClaimRefusal) return false;
        return guarded(() => {
          throw error;
        });
      }
    },
    /** Releases a claim of this process; leaves a record someone else holds now. */
    release: (file) => guarded(() => releaseRecord(testHome, file, process.pid)),
    append: (file, data) => guarded(() => ops.append(file, data)),
    remove: (target) => guarded(() => ops.remove(target)),
    /** Records this process (pid and start time) for stop.sh; refuses to run when it cannot. */
    register(role) {
      const file = path.join(testHome, "run", "procs", `${process.pid}.json`);
      guarded(() => writeRecord(testHome, file, process.pid, role));
      process.on("exit", () => {
        try {
          releaseRecord(testHome, file, process.pid);
        } catch {
          // Left for stop.sh, which tells a gone process from a running one.
        }
      });
    },
  };
}

/** git's environment without variables that could point it at another repository or config. */
function gitEnv() {
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!name.startsWith("GIT_")) env[name] = value;
  }
  return { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
}

/** A short fingerprint of a record's text, to tell one record from a later one at the same path. */
function recordDigest(text) {
  return crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);
}

module.exports = {
  ClaimRefusal,
  recordDigest,
  HarnessRefusal,
  canonical,
  claimRecord,
  readOwnedFile,
  releaseRecord,
  removeStaleRecord,
  gitEnv,
  harnessContext,
  isInside,
  normalizePort,
  processStart,
  recordState,
  safeOps,
  safeTarget,
  scanRecords,
  writeRecord,
};
