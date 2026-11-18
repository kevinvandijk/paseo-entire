#!/usr/bin/env bash
# Starts the test daemon in the background (pid file and log in the test home), then checks that
# 127.0.0.1:$PASEO_TEST_PORT answers with the test home's own server id.
#
# Usage: scripts/ui-test/start.sh [--real-agents]
#   --real-agents  give the daemon the real HOME, PATH and agent homes (~/.claude, ~/.codex), for a
#                  real Entire run; the default uses an isolated HOME, the fake Entire CLI and fake
#                  agent homes.
source "$(dirname "$0")/common.sh"

mode=fake
[ "${1:-}" = "--real-agents" ] && mode=real

[ -f "$TEST_HOME/config.json" ] || die "no test setup yet; run scripts/ui-test/setup.sh"
require_owned_home
listen="$(helper listen "$TEST_HOME/config.json")"
[ "$listen" = "127.0.0.1:$TEST_PORT" ] || die "$TEST_HOME/config.json listens on $listen, not 127.0.0.1:$TEST_PORT"

pid="$(test_daemon_pid)"
if [ -n "$pid" ]; then
  [ "$(current_agents_mode)" = "$mode" ] || die "the test daemon is running with $(current_agents_mode) agents; run stop.sh first"
  helper identity "$TEST_PORT" "$TEST_HOME" || die "pid $pid owns the test home's pid file, but the port does not answer as the test daemon"
  echo "The test daemon is already running (pid $pid, $mode agents)."
  exit 0
fi

holder="$(listening_pid "$TEST_PORT")"
[ -z "$holder" ] || die "port $TEST_PORT is in use by pid $holder; set PASEO_TEST_PORT and use a new test home"

mkdir -p "$TEST_TMP" "$ISOLATED_HOME"
echo "$mode" >"$AGENTS_FILE"
ptest daemon start --timeout 120
helper identity "$TEST_PORT" "$TEST_HOME" || die "the daemon on 127.0.0.1:$TEST_PORT is not the test daemon"
echo "Web UI: http://127.0.0.1:$TEST_PORT/"
