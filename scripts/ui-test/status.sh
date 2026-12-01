#!/usr/bin/env bash
# Shows the test daemon's state, its plugin and where things are. Read only.
#
# Usage: scripts/ui-test/status.sh
# BASH_SOURCE, not $0: the script can also be sourced.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

echo "Test home:   $TEST_HOME"
if ! helper marker-check "$TEST_HOME" >/dev/null 2>&1; then
  echo "Setup:       none (run scripts/ui-test/setup.sh)"
  exit 0
fi
daemon="$(test_daemon_state)"
pid=""
case "$daemon" in
  running\ *) pid="${daemon#running }" ;;
esac
if [ "$daemon" = "stopped" ]; then
  echo "Daemon:      not running"
elif [ -z "$pid" ]; then
  echo "Daemon:      unknown: ${daemon#unknown }"
else
  echo "Daemon:      running, pid $pid, $(current_agents_mode) agents"
  if helper identity "$TEST_PORT" "$TEST_HOME" 2>/dev/null; then
    echo "Web UI:      http://127.0.0.1:$TEST_PORT/"
  else
    echo "Web UI:      127.0.0.1:$TEST_PORT does not answer as the test daemon"
  fi
fi
echo "Log:         $TEST_HOME/daemon.log"
echo "Screenshots: $SCREENS_DIR"
echo "Fake mode:   $(cat "$MODE_FILE" 2>/dev/null || echo success)"
capture="$(capture_pid)"
[ -z "$capture" ] || echo "Capture:     running, pid $capture"
fakes="$(owned_fake_pids | tr '\n' ' ')"
[ -z "${fakes// /}" ] || echo "Fakes:       $fakes"
if [ -n "$pid" ]; then
  echo
  ptest plugin ls "$PLUGIN_ID" 2>/dev/null || echo "Plugin $PLUGIN_ID is not installed."
fi
