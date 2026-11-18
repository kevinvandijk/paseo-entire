#!/usr/bin/env bash
# Stops everything the harness started, and waits for it: a running screenshot capture (and its
# browser), the test daemon, and fake review processes. Only processes the harness recorded are
# signalled, each verified by its pid and start time. Exits non-zero when something is left.
#
# Usage: scripts/ui-test/stop.sh
source "$(dirname "$0")/common.sh"

require_owned_home
left=""

# The capture first, so it starts nothing new. Playwright closes its browser on SIGTERM.
pid="$(capture_pid)"
if [ -n "$pid" ]; then
  echo "Stopping the screenshot capture (pid $pid)"
  kill -TERM "$pid" 2>/dev/null || true
  rest="$(wait_gone "$pid" 20)"
  [ -z "$rest" ] && rm -f "$CAPTURE_FILE" || left="$left capture:$pid"
fi

pid="$(test_daemon_pid)"
if [ -n "$pid" ]; then
  ptest daemon stop --timeout 30 || true
  rest="$(wait_gone "$pid" 40)"
  [ -z "$rest" ] || left="$left daemon:$pid"
else
  echo "The test daemon is not running."
fi

fakes="$(owned_fake_pids | tr '\n' ' ')"
if [ -n "${fakes// /}" ]; then
  echo "Stopping fake review processes: $fakes"
  for pid in $fakes; do kill -TERM "$pid" 2>/dev/null || true; done
  rest="$(wait_gone "$fakes" 10)"
  for pid in $rest; do
    # Still the same process? Then force it.
    if [ -n "$(owned_fake_pids | grep -x "$pid" || true)" ]; then kill -KILL "$pid" 2>/dev/null || true; fi
  done
  rest="$(wait_gone "$rest" 5)"
  [ -z "${rest// /}" ] || left="$left fakes:$rest"
  owned_fake_pids >/dev/null
fi

if [ -n "$left" ]; then
  die "still running:$left"
fi
echo "Stopped."
