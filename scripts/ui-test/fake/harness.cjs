"use strict";
// Guards for the fakes of the UI test harness, installed as <test home>/fake/lib/harness.cjs.
// A fake runs only from a verified test home (one that carries the harness's ownership marker
// naming itself), writes only inside it, and acts only on checkouts under its fixtures folder.
// Whatever invokes a fake anywhere else gets an error and no file is written.

const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MARKER = ".paseo-entire-ui-test";
const HARNESS = "paseo-entire-ui-test";

function refuse(message) {
  process.stderr.write(`fake: ${message}\n`);
  process.exit(3);
}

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

function isInside(child, base) {
  const relative = path.relative(base, child);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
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
    /** A path this fake may write, which must lie inside the test home. */
    writable(target) {
      const resolved = canonical(target);
      if (!isInside(resolved, testHome)) refuse(`refusing to write ${resolved}: outside the test home`);
      return resolved;
    },
    /** Records this process (pid and start time) so stop.sh can verify it before signalling. */
    register(role) {
      const file = path.join(testHome, "run", "procs", `${process.pid}.json`);
      let start = "";
      try {
        start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(process.pid)], { encoding: "utf8" }).trim();
      } catch {
        return;
      }
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ pid: process.pid, lstart: start, role })}\n`);
      process.on("exit", () => fs.rmSync(file, { force: true }));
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

module.exports = { harnessContext, gitEnv, canonical, isInside };
