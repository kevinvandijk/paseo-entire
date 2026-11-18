#!/usr/bin/env bash
# Screenshots every plugin state in the test daemon's web UI (see driver.mjs for the options).
# Start from a fresh setup for the full run: the first states expect an unconfigured repository.
#
# Usage: scripts/ui-test/screenshot.sh [--states a,b] [--views a,b]
#        scripts/ui-test/screenshot.sh --states panel-ready --real-repo <checkout> --profile <name>
source "$(dirname "$0")/common.sh"

require_owned_home
[ -n "$(test_daemon_pid)" ] || die "the test daemon is not running; run scripts/ui-test/start.sh"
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
    ptest project create "$real_repo" >/dev/null
    echo "Added the project $real_repo to the test daemon"
  fi
  if ! ptest workspace ls --json 2>/dev/null | grep -q "\"cwd\": \"$real_repo\""; then
    ptest workspace create --isolation local --path "$real_repo" >/dev/null
    echo "Added a workspace for $real_repo"
  fi
elif [ "$(current_agents_mode)" != "fake" ]; then
  die "the scripted states need the fake agents: stop.sh && start.sh"
fi

# A full run starts from an unconfigured repository: clear the plugin's settings and run history
# in the test daemon, and the scratch repository's review files.
if [ $# -eq 0 ]; then
  # Each path is checked to lie inside the test home (or its fixtures) before it is deleted.
  remove_inside() {
    local base="$1" target="$2"
    helper inside "$target" "$base" || die "refusing to delete $target"
    rm -rf "$target"
  }
  remove_inside "$TEST_HOME/plugin-settings" "$TEST_HOME/plugin-settings/$PLUGIN_ID/repos.json"
  for name in review-gate entire-review entire-sessions; do remove_inside "$FIXTURES_DIR" "$FIXTURE_REPO/.git/$name"; done
  remove_inside "$FAKE_DIR" "$FAKE_DIR/claude-home/projects"
  remove_inside "$FAKE_DIR" "$FAKE_DIR/codex-home/sessions"
  helper inside "$SCREENS_DIR" "$TEST_HOME" || die "refusing to clear $SCREENS_DIR"
  find "$SCREENS_DIR" -maxdepth 1 -type f -name '*.png' -delete
  ptest plugin reload "$PLUGIN_ID" >/dev/null
  # A new agent, so its chat holds only this run's timeline rows.
  ptest agent delete --cwd "$FIXTURE_REPO" >/dev/null 2>&1 || true
  start_example_agent
  sleep 12
  echo "Reset the test plugin's settings and history, and the example agent."
fi

mkdir -p "$SCREENS_DIR" "$RUN_DIR"
# The driver records itself in run/capture.json (pid and start time) for stop.sh and remove.sh.
PASEO_TEST_HOME="$TEST_HOME" PASEO_TEST_PORT="$TEST_PORT" PASEO_TEST_PLUGIN_ID="$PLUGIN_ID" \
  UI_TEST_FIXTURE_REPO="$FIXTURE_REPO" UI_TEST_SCREENS="$SCREENS_DIR" UI_TEST_ISOLATED_HOME="$ISOLATED_HOME" \
  "$NODE_BIN" "$HARNESS_DIR/driver.mjs" "$@"
