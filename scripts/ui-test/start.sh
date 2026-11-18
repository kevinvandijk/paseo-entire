#!/usr/bin/env bash
# Starts the test daemon in the background (pid file and log in the test home).
#
# Usage: scripts/ui-test/start.sh [--real-agents]
#   --real-agents  give the daemon the real PATH and agent homes (~/.claude, ~/.codex), for a
#                  real Entire run; the default uses the fake Entire CLI and fake agent homes.
source "$(dirname "$0")/common.sh"

mode=fake
[ "${1:-}" = "--real-agents" ] && mode=real

[ -f "$TEST_HOME/config.json" ] || die "no test setup yet; run scripts/ui-test/setup.sh"
grep -q "\"127.0.0.1:$TEST_PORT\"" "$TEST_HOME/config.json" || die "$TEST_HOME/config.json does not listen on 127.0.0.1:$TEST_PORT"

pid="$(test_daemon_pid)"
if [ -n "$pid" ]; then
  if [ "$(current_agents_mode)" = "$mode" ]; then
    echo "The test daemon is already running (pid $pid, $mode agents)."
    exit 0
  fi
  die "the test daemon is running with $(current_agents_mode) agents; run stop.sh first"
fi

holder="$(listening_pid "$TEST_PORT")"
[ -z "$holder" ] || die "port $TEST_PORT is in use by pid $holder; set PASEO_TEST_PORT and rerun setup.sh with a new test home"

mkdir -p "$TEST_TMP"
echo "$mode" >"$AGENTS_FILE"
ptest daemon start --timeout 120
echo "Web UI: http://127.0.0.1:$TEST_PORT/"
