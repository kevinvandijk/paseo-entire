#!/usr/bin/env bash
# Starts the test daemon in the background (pid file and log in the test home), then checks that
# 127.0.0.1:$PASEO_TEST_PORT answers with the test home's own server id.
#
# Usage: scripts/ui-test/start.sh [--real-agents]
#   --real-agents  for a real Entire run: the real Entire CLI (through a wrapper that gives it, and
#                  so its reviewers, the real HOME) and the real agent folders for the plugin to
#                  read. The daemon keeps its isolated HOME in both modes. The default uses the
#                  fake Entire CLI and fake agent homes.
# Run it directly; sourcing it is not supported.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

mode=fake
[ "${1:-}" = "--real-agents" ] && mode=real

[ -f "$TEST_HOME/config.json" ] || die "no test setup yet; run scripts/ui-test/setup.sh"
require_owned_home

# One start at a time per test home: the state check, the mode it writes and the launch belong
# together, so a concurrent start in the other mode cannot change the mode under this one.
helper safe-mkdir "$TEST_HOME" "$RUN_DIR" || die "cannot create $RUN_DIR safely"
claim="$(helper proc-claim "$TEST_HOME" "$START_LOCK" "$$" "start.sh" 2>&1)" || die "another start is running for $TEST_HOME: ${claim#ui-test: }"
# Released only while it is still this start's own claim.
trap 'helper proc-release "$TEST_HOME" "$START_LOCK" "$$" >/dev/null 2>&1 || true' EXIT
# Ownership again, now that the lock is held: a removal that began meanwhile marked the home.
require_owned_home

# Fake mode only works with the fake Entire CLI first on PATH: without it, the lookup would go
# on to a real Entire CLI further down the daemon's PATH.
if [ "$mode" = "fake" ]; then
  for tool in "$FAKE_DIR/bin/entire" "$FAKE_DIR/bin/review-gate" "$FAKE_DIR/agents/claude" "$FAKE_DIR/agents/codex"; do
    helper safe-check "$TEST_HOME" "$tool" >/dev/null 2>&1 && [ -f "$tool" ] && [ -x "$tool" ] ||
      die "the fake tool $tool is missing or not usable; run scripts/ui-test/setup.sh"
  done
  helper safe-check "$TEST_HOME" "$FAKE_DIR/lib/harness.cjs" >/dev/null 2>&1 && [ -f "$FAKE_DIR/lib/harness.cjs" ] ||
    die "the fakes' library is missing; run scripts/ui-test/setup.sh"
fi
listen="$(helper listen "$TEST_HOME/config.json")" || die "cannot read the listen address from $TEST_HOME/config.json"
[ "$listen" = "127.0.0.1:$TEST_PORT" ] || die "$TEST_HOME/config.json listens on $listen, not 127.0.0.1:$TEST_PORT"

daemon="$(test_daemon_state)"
case "$daemon" in
  running\ * | stopped) ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac
pid="${daemon#running }"
[ "$daemon" != "stopped" ] || pid=""
if [ -n "$pid" ]; then
  [ "$(current_agents_mode)" = "$mode" ] || die "the test daemon is running with $(current_agents_mode) agents; run stop.sh first"
  helper identity "$TEST_PORT" "$TEST_HOME" || die "pid $pid owns the test home's pid file, but the port does not answer as the test daemon"
  echo "The test daemon is already running (pid $pid, $mode agents)."
  exit 0
fi

holder="$(listening_pid "$TEST_PORT")"
[ -z "$holder" ] || die "port $TEST_PORT is in use by pid $holder; set PASEO_TEST_PORT and use a new test home"

# Every step fails explicitly: a refused (for example symlinked) isolated HOME must never be
# followed by a daemon start, even where `set -e` is off.
helper safe-mkdir "$TEST_HOME" "$TEST_TMP" "$ISOLATED_HOME" || die "refusing to start: cannot create the test daemon's folders safely"
if [ "$mode" = "real" ]; then
  # The wrapper is the only way the user's setup reaches a process: the real Entire CLI, and so
  # its reviewers and judge, get the real HOME and the user's git and agent configuration. The
  # daemon keeps the isolated HOME.
  real_entire="$(command -v entire || true)"
  [ -n "$real_entire" ] || die "the Entire CLI is not on PATH"
  ! helper inside "$real_entire" "$TEST_HOME" 2>/dev/null || die "$real_entire is inside the test home, not the real Entire CLI"
  case "$real_entire$REAL_HOME" in *"'"*) die "paths with a single quote are not supported" ;; esac
  wrapper="#!/bin/sh
# Real-agents mode of the UI test harness: runs the real Entire CLI with the user's HOME.
exec /usr/bin/env -u CLAUDE_CONFIG_DIR -u CODEX_HOME -u GIT_CONFIG_GLOBAL -u GIT_CONFIG_NOSYSTEM HOME='$REAL_HOME' '$real_entire' \"\$@\""
  helper safe-write "$TEST_HOME" "$REAL_BIN/entire" "$wrapper" 755 || die "refusing to start: cannot write $REAL_BIN/entire safely"
fi
helper safe-write "$TEST_HOME" "$AGENTS_FILE" "$mode" || die "refusing to start: cannot write $AGENTS_FILE safely"
# This invocation's mode, not the saved one read back.
ptest_mode "$mode" daemon start --timeout 120 || die "the test daemon did not start; see $TEST_HOME/daemon.log"
helper identity "$TEST_PORT" "$TEST_HOME" || die "the daemon on 127.0.0.1:$TEST_PORT is not the test daemon"
echo "Web UI: http://127.0.0.1:$TEST_PORT/"
