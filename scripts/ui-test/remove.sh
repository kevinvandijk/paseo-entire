#!/usr/bin/env bash
# Removes the whole test setup: stops the test daemon and deletes the test home (its config,
# data, plugin cache, logs, fake tools, scratch repository and screenshots).
#
# Usage: scripts/ui-test/remove.sh --yes
source "$(dirname "$0")/common.sh"

[ "${1:-}" = "--yes" ] || die "this deletes $TEST_HOME; run with --yes to confirm"

"$HARNESS_DIR/stop.sh"
[ -z "$(test_daemon_pid)" ] || die "the test daemon is still running; not deleting $TEST_HOME"
if [ -d "$TEST_HOME" ]; then
  rm -rf "$TEST_HOME"
  echo "Deleted $TEST_HOME"
fi
echo "Done. The regular Paseo daemon and ~/.paseo were not touched."
