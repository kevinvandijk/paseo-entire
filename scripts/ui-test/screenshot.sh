#!/usr/bin/env bash
# Screenshots every plugin state in the test daemon's web UI (see driver.mjs for the options).
# Start from a fresh setup for the full run: the first states expect an unconfigured repository.
#
# Usage: scripts/ui-test/screenshot.sh [--states a,b] [--views a,b]
#        scripts/ui-test/screenshot.sh --states panel-ready --real-repo <checkout> --profile <name>
# BASH_SOURCE, not $0: the script can also be sourced.
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_owned_home
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ *) ;;
  stopped) die "the test daemon is not running; run scripts/ui-test/start.sh" ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac
helper identity "$TEST_PORT" "$TEST_HOME" || die "127.0.0.1:$TEST_PORT is not the test daemon"
[ -z "$(capture_pid)" ] || die "another screenshot capture is running (pid $(capture_pid))"
[ -d "$REPO_DIR/node_modules/playwright" ] || die "playwright is missing; run npm install"

real_repo=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [ "${args[$i]}" = "--real-repo" ] && real_repo="${args[$((i + 1))]:-}"
done
if [ -n "$real_repo" ]; then
  [ "$(current_agents_mode)" = "real" ] || die "a real run needs the daemon started with: stop.sh && start.sh --real-agents"
  real_repo="$(cd "$real_repo" && pwd)"
  if ! ptest project ls --json 2>/dev/null | grep -q "\"$real_repo\""; then
    ptest project create "$real_repo" >/dev/null || die "cannot add $real_repo as a project"
    echo "Added the project $real_repo to the test daemon"
  fi
  if ! ptest workspace ls --json 2>/dev/null | grep -q "\"cwd\": \"$real_repo\""; then
    ptest workspace create --isolation local --path "$real_repo" >/dev/null || die "cannot add a workspace for $real_repo"
    echo "Added a workspace for $real_repo"
  fi
elif [ "$(current_agents_mode)" != "fake" ]; then
  die "the scripted states need the fake agents: stop.sh && start.sh"
fi

# A full run starts from an unconfigured repository: clear the plugin's settings and run history
# in the test daemon, and the scratch repository's review files.
if [ $# -eq 0 ]; then
  # Each deletion is anchored to the canonical test home (no symlinked path components).
  remove_inside() { helper remove-inside "$TEST_HOME" "$1" || die "refusing to delete $1"; }
  remove_inside "$TEST_HOME/plugin-settings/$PLUGIN_ID/repos.json"
  for name in review-gate entire-review entire-sessions; do remove_inside "$FIXTURE_REPO/.git/$name"; done
  remove_inside "$FAKE_DIR/claude-home/projects"
  remove_inside "$FAKE_DIR/codex-home/sessions"
  remove_inside "$SCREENS_DIR"
  ptest plugin reload "$PLUGIN_ID" >/dev/null || die "cannot reload the test plugin"
  # A new agent, so its chat holds only this run's timeline rows.
  ptest agent delete --cwd "$FIXTURE_REPO" >/dev/null 2>&1 || true
  start_example_agent || die "cannot start the mock agent"
  sleep 12
  echo "Reset the test plugin's settings and history, and the example agent."
fi

helper safe-mkdir "$TEST_HOME" "$SCREENS_DIR" "$RUN_DIR" || die "cannot create the screenshot folders safely"
# The driver records itself in run/capture.json (pid and start time) for stop.sh and remove.sh.
PASEO_TEST_HOME="$TEST_HOME" PASEO_TEST_PORT="$TEST_PORT" PASEO_TEST_PLUGIN_ID="$PLUGIN_ID" \
  UI_TEST_FIXTURE_REPO="$FIXTURE_REPO" UI_TEST_SCREENS="$SCREENS_DIR" UI_TEST_ISOLATED_HOME="$ISOLATED_HOME" \
  "$NODE_BIN" "$HARNESS_DIR/driver.mjs" "$@"
