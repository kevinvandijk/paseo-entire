#!/usr/bin/env bash
# Stops the test daemon and any fake review processes it left behind.
#
# Usage: scripts/ui-test/stop.sh
source "$(dirname "$0")/common.sh"

if [ -n "$(test_daemon_pid)" ]; then
  ptest daemon stop --timeout 30
else
  echo "The test daemon is not running."
fi

# Fake reviewers, judges and gates all run from the test home's fake directory.
leftovers="$(pgrep -f "$FAKE_DIR/" || true)"
if [ -n "$leftovers" ]; then
  echo "Stopping fake processes: $(echo $leftovers)"
  kill $leftovers 2>/dev/null || true
fi
