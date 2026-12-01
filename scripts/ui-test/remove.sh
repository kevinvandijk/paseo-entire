#!/usr/bin/env bash
# Removes the whole test setup: stops everything the harness started, checks that nothing of it
# still runs, then deletes the test home (config, data, logs, isolated HOME, fake tools, scratch
# repository and screenshots). It deletes only a folder that carries the harness's ownership
# marker for itself, and refuses while a screenshot capture runs.
#
# Usage: scripts/ui-test/remove.sh --yes
# BASH_SOURCE, not $0: the script can also be sourced.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

[ "${1:-}" = "--yes" ] || die "this deletes $TEST_HOME; run with --yes to confirm"
if [ ! -e "$TEST_HOME" ]; then
  echo "$TEST_HOME does not exist; nothing to remove."
  exit 0
fi
require_owned_home

pid="$(capture_pid)"
[ -z "$pid" ] || die "a screenshot capture is running (pid $pid); wait for it or run stop.sh first"
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ * | stopped) ;;
  *) die "$(unknown_daemon_message "$daemon"); not deleting $TEST_HOME" ;;
esac
unknown="$(unknown_records | tr '\n' ' ')"
[ -z "${unknown// /}" ] || die "cannot check the processes recorded in: $unknown; not deleting $TEST_HOME"

"$HARNESS_DIR/stop.sh" || die "could not stop everything; not deleting $TEST_HOME"
# Only a verified "stopped" lets the test home go.
daemon="$(test_daemon_state)"
case "$daemon" in
  stopped) ;;
  running\ *) die "the test daemon still runs (pid ${daemon#running }); not deleting $TEST_HOME" ;;
  *) die "$(unknown_daemon_message "$daemon"); not deleting $TEST_HOME" ;;
esac
[ -z "$(owned_fake_pids)" ] || die "fake processes still run; not deleting $TEST_HOME"
[ "$(capture_state)" = "gone" ] || die "a screenshot capture still runs or cannot be checked; not deleting $TEST_HOME"
unknown="$(unknown_records | tr '\n' ' ')"
[ -z "${unknown// /}" ] || die "cannot check the processes recorded in: $unknown; not deleting $TEST_HOME"

require_owned_home
rm -rf "$TEST_HOME" || die "could not delete all of $TEST_HOME"
echo "Deleted $TEST_HOME"
echo "Done. The regular Paseo daemon, ~/.paseo and your agent folders were not touched."
