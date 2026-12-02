#!/usr/bin/env bash
# Stops everything the harness started, and waits for it: a running screenshot capture (and its
# browser), the test daemon, and fake review processes. Only processes the harness recorded are
# signalled: each record must sit under the test home (no symlinked folders), and its process is
# checked again (pid and start time) right before the signal. The harness only ever sends
# SIGTERM: a process that is still there after the wait is reported, with how to stop it by hand,
# and the script exits non-zero. It also exits non-zero when a record cannot be checked or the
# record folder cannot be listed.
#
# Usage: scripts/ui-test/stop.sh   (run it directly; sourcing it is not supported)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_owned_home
problems=()

report() {
  problems+=("$1")
}

survivor() {
  report "$1 (pid $2) did not end after SIGTERM; check it with \"ps -p $2\" and stop it by hand with \"kill $2\""
}

# Sends SIGTERM to the recorded process (checked right before), then waits up to $3 seconds of
# elapsed time for it to end. What is left is reported by the caller.
stop_record() {
  local record="$1" label="$2" seconds="$3" pid status=0
  pid="$(helper proc-signal "$TEST_HOME" "$record" TERM 2>/dev/null)" || status=$?
  [ "$status" = 0 ] || return 0
  echo "Stopping $label (pid ${pid#signalled })"
  wait_record_gone "$record" "$seconds" >/dev/null
}

# The capture first, so it starts nothing new. Playwright closes its browser on SIGTERM.
if [ -e "$CAPTURE_FILE" ] || [ -L "$CAPTURE_FILE" ]; then
  stop_record "$CAPTURE_FILE" "screenshot capture" 20
  case "$(capture_state)" in
    gone) helper proc-remove-stale "$TEST_HOME" "$CAPTURE_FILE" >/dev/null 2>&1 || true ;;
    alive\ *) survivor "the screenshot capture" "$(capture_pid)" ;;
    *) report "cannot check the screenshot capture recorded in $CAPTURE_FILE" ;;
  esac
fi

# Only a verified state goes on: a daemon that cannot be checked is never reported as stopped.
# The signal goes to the process daemon-state verified (its pid file is a plain file of the test
# home, and its listener on the test port is it or its child and answers with the test home's
# server id), checked again right before; paseo is never asked to read the pid file for a stop.
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ *)
    status=0
    helper daemon-signal "$TEST_HOME" "$TEST_PORT" TERM >/dev/null || status=$?
    if [ "$status" = 2 ]; then
      # Not signalled: it may have ended between the checks. A fresh check decides.
      daemon="$(test_daemon_state)"
      case "$daemon" in
        stopped) ;;
        *) die "the test daemon could not be verified for its stop signal: ${daemon#unknown }. $(unknown_daemon_message "$daemon")" ;;
      esac
    else
      # Up to 40 s of elapsed time (a check that cannot get an answer takes a few seconds).
      deadline=$(($(date +%s) + 40))
      while :; do
        daemon="$(test_daemon_state)"
        [ "$daemon" = "stopped" ] && break
        [ "$(date +%s)" -lt "$deadline" ] || break
        sleep 0.25
      done
    fi
    case "$daemon" in
      stopped) ;;
      running\ *)
        report "the test daemon (pid ${daemon#running }) did not stop after SIGTERM; check it with \"paseo daemon status --home $TEST_HOME\" and stop it by hand with \"kill ${daemon#running }\""
        ;;
      *) die "$(unknown_daemon_message "$daemon")" ;;
    esac
    ;;
  stopped) echo "The test daemon is not running." ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac

# fake_records prints "alive <pid> <record>" or "unknown <record>" (an uncheckable record, or the
# record folder itself when it cannot be listed). Each live fake gets one SIGTERM; one that
# registers while earlier ones are being stopped shows up in the next pass.
signalled=" "
for _ in 1 2 3 4 5; do
  found=""
  while read -r state rest; do
    [ "$state" = "alive" ] || continue
    record="${rest#* }"
    case "$signalled" in *" $record "*) continue ;; esac
    signalled="$signalled$record "
    found=1
    stop_record "$record" "fake review process" 10
  done < <(fake_records)
  [ -n "$found" ] || break
done
# Whatever the last scan still finds is reported, never passed over.
while read -r state rest; do
  case "$state" in
    alive) survivor "a fake review process" "${rest%% *}" ;;
    unknown) report "cannot check the process recorded in $rest" ;;
  esac
done < <(fake_records)

if [ "${#problems[@]}" -gt 0 ]; then
  printf 'ui-test: %s\n' "${problems[@]}" >&2
  exit 1
fi
echo "Stopped."
