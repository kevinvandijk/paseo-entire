#!/usr/bin/env bash
# Stops everything the harness started, and waits for it: a running screenshot capture (and its
# browser), the test daemon, and fake review processes. Only processes the harness recorded are
# signalled, and each is checked again (pid and start time) right before its signal. Exits
# non-zero when something is left or a record cannot be checked.
#
# Usage: scripts/ui-test/stop.sh
# BASH_SOURCE, not $0: the script can also be sourced.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_owned_home
left=""

# Signals the recorded process (checked right before), waits, then forces it once.
stop_record() {
  local record="$1" label="$2" seconds="$3" pid
  pid="$(helper proc-signal "$record" TERM 2>/dev/null)" || {
    case $? in
      1) return 0 ;;
      *) left="$left $label(unknown:$record)"; return 0 ;;
    esac
  }
  pid="${pid#signalled }"
  echo "Stopping $label (pid $pid)"
  if [ -n "$(wait_gone "$pid" "$seconds")" ]; then
    helper proc-signal "$record" KILL >/dev/null 2>&1 || true
    [ -z "$(wait_gone "$pid" 5)" ] || left="$left $label:$pid"
  fi
}

# The capture first, so it starts nothing new. Playwright closes its browser on SIGTERM.
if [ -e "$CAPTURE_FILE" ]; then
  stop_record "$CAPTURE_FILE" "screenshot capture" 20
  [ "$(capture_state)" != "gone" ] || helper remove-inside "$TEST_HOME" "$CAPTURE_FILE" || true
fi

# Only a verified state goes on: a daemon that cannot be checked is never reported as stopped.
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ *)
    pid="${daemon#running }"
    ptest daemon stop --timeout 30 || true
    [ -z "$(wait_gone "$pid" 40)" ] || left="$left daemon:$pid"
    daemon="$(test_daemon_state)"
    case "$daemon" in
      stopped) ;;
      unknown\ *) die "$(unknown_daemon_message "$daemon")" ;;
      *) left="$left daemon:${daemon#running }" ;;
    esac
    ;;
  stopped) echo "The test daemon is not running." ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac

# fake_records prints "alive <pid> <record>" or "unknown <record>".
while read -r state rest; do
  case "$state" in
    alive) stop_record "${rest#* }" "fake review process" 10 ;;
    unknown) left="$left fake(unknown:$rest)" ;;
  esac
done < <(fake_records)
# Records of processes that are gone now are cleaned up.
fake_records >/dev/null

[ -z "$left" ] || die "still running or not checkable:$left"
echo "Stopped."
