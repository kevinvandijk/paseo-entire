#!/usr/bin/env bash
# Shows the test daemon's state, its plugin and where things are.
#
# Usage: scripts/ui-test/status.sh
source "$(dirname "$0")/common.sh"

echo "Test home:   $TEST_HOME"
pid="$(test_daemon_pid)"
if [ -z "$pid" ]; then
  echo "Daemon:      not running"
  exit 0
fi
echo "Daemon:      running, pid $pid, $(current_agents_mode) agents"
echo "Web UI:      http://127.0.0.1:$TEST_PORT/"
echo "Log:         $TEST_HOME/daemon.log"
echo "Screenshots: $SCREENS_DIR"
echo "Fake mode:   $(cat "$MODE_FILE" 2>/dev/null || echo success)"
echo
ptest plugin ls "$PLUGIN_ID" 2>/dev/null || echo "Plugin $PLUGIN_ID is not installed."
