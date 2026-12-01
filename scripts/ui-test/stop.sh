#!/usr/bin/env bash
# Stops everything the harness started, and waits for it: a running screenshot capture (and its
# browser), the test daemon, and fake review processes. Only processes the harness recorded are
# signalled: each record must sit under the test home (no symlinked folders), and its process is
# checked again (pid and start time) right before its signal. Exits non-zero when something is
# left, a record cannot be checked, or the record folder cannot be listed.
#
# Usage: scripts/ui-test/stop.sh   (run it directly; sourcing it is not supported)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_owned_home
left=""

# Signals the recorded process (checked right before), waits for that process (by pid and start
# time, not a pid that may be reused) to end, then forces it once. The wait and the force are
# bound to the very record TERM went to (its digest): a process that claimed the file since,
# such as a new capture, is neither waited for nor killed.
stop_record() {
  local record="$1" label="$2" seconds="$3" out pid digest status=0
  out="$(helper proc-signal "$TEST_HOME" "$record" TERM 2>/dev/null)" || status=$?
  case "$status" in
    0) ;;
    1) return 0 ;;
    *)
      left="$left $label(unknown:$record)"
      return 0
      ;;
  esac
  out="${out#signalled }"
  pid="${out%% *}"
  digest="${out#* }"
  echo "Stopping $label (pid $pid)"
  if [ -n "$(wait_record_gone "$record" "$seconds" "$digest")" ]; then
    helper proc-signal "$TEST_HOME" "$record" KILL "$digest" >/dev/null 2>&1 || true
    [ -z "$(wait_record_gone "$record" 5 "$digest")" ] || left="$left $label:$pid"
  fi
}

# The capture first, so it starts nothing new. Playwright closes its browser on SIGTERM.
if [ -e "$CAPTURE_FILE" ]; then
  stop_record "$CAPTURE_FILE" "screenshot capture" 20
  # Only while it is still the record of a process that is gone: a new capture's claim stays.
  helper proc-remove-stale "$TEST_HOME" "$CAPTURE_FILE" >/dev/null 2>&1 || true
fi

# Only a verified state goes on: a daemon that cannot be checked is never reported as stopped.
# The signal goes to the process daemon-state verified (its pid file is a plain file of the test
# home, and its listener on the test port is it or its child and answers with the test home's
# server id), checked again right before; paseo is never asked to read the pid file for a stop.
# The wait is on that state too, not on the bare pid.
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ *)
    status=0
    helper daemon-signal "$TEST_HOME" "$TEST_PORT" TERM >/dev/null || status=$?
    case "$status" in
      0 | 1) ;;
      *) die "$(unknown_daemon_message "$(test_daemon_state)")" ;;
    esac
    # Up to 40 s of elapsed time (a check that cannot get an answer takes a few seconds).
    deadline=$(($(date +%s) + 40))
    while :; do
      daemon="$(test_daemon_state)"
      [ "$daemon" = "stopped" ] && break
      [ "$(date +%s)" -lt "$deadline" ] || break
      sleep 0.25
    done
    case "$daemon" in
      stopped) ;;
      unknown\ *) die "$(unknown_daemon_message "$daemon")" ;;
      *) left="$left daemon:${daemon#running }" ;;
    esac
    ;;
  stopped) echo "The test daemon is not running." ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac

# fake_records prints "alive <pid> <record>" or "unknown <record>" (an uncheckable record, or the
# record folder itself when it cannot be listed). A fake that registers while earlier ones are
# being stopped shows up in the next pass.
for _ in 1 2 3 4 5; do
  found=""
  while read -r state rest; do
    [ "$state" = "alive" ] || continue
    found=1
    stop_record "${rest#* }" "fake review process" 10
  done < <(fake_records)
  [ -n "$found" ] || break
done
# Whatever the last scan still finds is reported, never passed over.
while read -r state rest; do
  case "$state" in
    alive) left="$left fake:${rest%% *}" ;;
    unknown) left="$left fake(unknown:$rest)" ;;
  esac
done < <(fake_records)

[ -z "$left" ] || die "still running or not checkable:$left"
echo "Stopped."
