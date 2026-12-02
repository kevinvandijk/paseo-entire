#!/usr/bin/env bash
# Shows the test daemon's state, its plugin and where things are. Read only: it deletes nothing,
# not even records of processes that are gone.
#
# Usage: scripts/ui-test/status.sh   (run it directly; sourcing it is not supported)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

echo "Test home:   $TEST_HOME"
case "$(helper marker-check "$TEST_HOME" --removing-ok 2>/dev/null)" in
  owned) ;;
  removing)
    echo "Setup:       a removal has not finished (run scripts/ui-test/remove.sh --yes)"
    exit 0
    ;;
  *)
    echo "Setup:       none (run scripts/ui-test/setup.sh)"
    exit 0
    ;;
esac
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
case "$(capture_state)" in
  alive\ *) echo "Capture:     running, pid $(capture_pid)" ;;
  unknown) echo "Capture:     cannot be checked ($CAPTURE_FILE); stop.sh and remove.sh refuse until it can" ;;
esac
records="$(fake_records_readonly)"
fakes="$(printf '%s\n' "$records" | awk '$1 == "alive" { print $2 }' | tr '\n' ' ')"
[ -z "${fakes// /}" ] || echo "Fakes:       $fakes"
# One line each, with the whole path (it may contain spaces).
printf '%s\n' "$records" | sed -n 's/^unknown //p' | while IFS= read -r unchecked; do
  echo "Unchecked:   $unchecked"
done
if [ -n "$pid" ]; then
  echo
  ptest plugin ls "$PLUGIN_ID" 2>/dev/null || echo "Plugin $PLUGIN_ID is not installed."
fi
