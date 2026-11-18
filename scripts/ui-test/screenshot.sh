#!/usr/bin/env bash
# Screenshots every plugin state in the test daemon's web UI (see driver.mjs for the options).
# Start from a fresh setup for the full run: the first states expect an unconfigured repository.
#
# Usage: scripts/ui-test/screenshot.sh [--states a,b] [--views a,b]
#        scripts/ui-test/screenshot.sh --states panel-ready --real-repo <checkout> --profile <name>
source "$(dirname "$0")/common.sh"

[ -n "$(test_daemon_pid)" ] || die "the test daemon is not running; run scripts/ui-test/start.sh"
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
  rm -f "$TEST_HOME/plugin-settings/$PLUGIN_ID/repos.json"
  rm -rf "$FIXTURE_REPO/.git/review-gate" "$FIXTURE_REPO/.git/entire-review" "$FIXTURE_REPO/.git/entire-sessions"
  rm -rf "$FAKE_DIR/claude-home/projects" "$FAKE_DIR/codex-home/sessions"
  rm -f "$SCREENS_DIR"/*.png
  ptest plugin reload "$PLUGIN_ID" >/dev/null
  # A new agent, so its chat holds only this run's timeline rows.
  ptest agent delete --cwd "$FIXTURE_REPO" >/dev/null 2>&1 || true
  start_example_agent
  sleep 12
  echo "Reset the test plugin's settings and history, and the example agent."
fi

mkdir -p "$SCREENS_DIR"
PASEO_TEST_HOME="$TEST_HOME" PASEO_TEST_PORT="$TEST_PORT" PASEO_TEST_PLUGIN_ID="$PLUGIN_ID" \
  UI_TEST_FIXTURE_REPO="$FIXTURE_REPO" UI_TEST_SCREENS="$SCREENS_DIR" \
  "$NODE_BIN" "$HARNESS_DIR/driver.mjs" "$@"
