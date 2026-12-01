#!/usr/bin/env bash
# Starts the test daemon in the background (pid file and log in the test home), then checks that
# 127.0.0.1:$PASEO_TEST_PORT answers with the test home's own server id.
#
# Usage: scripts/ui-test/start.sh [--real-agents]
#   --real-agents  for a real Entire run: the real Entire CLI (through a wrapper that gives it, and
#                  so its reviewers, the real HOME) and the real agent folders for the plugin to
#                  read. The daemon keeps its isolated HOME in both modes. The default uses the
#                  fake Entire CLI and fake agent homes.
# BASH_SOURCE, not $0: the script can also be sourced.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

mode=fake
[ "${1:-}" = "--real-agents" ] && mode=real

[ -f "$TEST_HOME/config.json" ] || die "no test setup yet; run scripts/ui-test/setup.sh"
require_owned_home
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
ptest daemon start --timeout 120 || die "the test daemon did not start; see $TEST_HOME/daemon.log"
helper identity "$TEST_PORT" "$TEST_HOME" || die "the daemon on 127.0.0.1:$TEST_PORT is not the test daemon"
echo "Web UI: http://127.0.0.1:$TEST_PORT/"
