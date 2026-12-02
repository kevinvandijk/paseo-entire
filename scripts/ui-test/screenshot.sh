#!/usr/bin/env bash
# Screenshots every plugin state in the test daemon's web UI (see driver.mjs for the options).
# Start from a fresh setup for the full run: the first states expect an unconfigured repository.
#
# Usage: scripts/ui-test/screenshot.sh [--states a,b] [--views a,b]
#        scripts/ui-test/screenshot.sh --states panel-ready --real-repo <checkout> --profile <name>
# Run it directly; sourcing it is not supported (it ends by replacing itself with the driver).
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

require_owned_home
daemon="$(test_daemon_state)"
case "$daemon" in
  running\ *) ;;
  stopped) die "the test daemon is not running; run scripts/ui-test/start.sh" ;;
  *) die "$(unknown_daemon_message "$daemon")" ;;
esac
helper identity "$TEST_PORT" "$TEST_HOME" || die "127.0.0.1:$TEST_PORT is not the test daemon"
[ -d "$REPO_DIR/node_modules/playwright" ] || die "playwright is missing; run npm install"

# Claims the capture before anything is reset: of two captures at once only one goes on, and one
# that cannot be checked stops this one. The driver replaces this process below (exec, same pid
# and start time) and keeps the claim.
helper safe-mkdir "$TEST_HOME" "$SCREENS_DIR" "$RUN_DIR" || die "cannot create the screenshot folders safely"
claim="$(helper proc-claim "$TEST_HOME" "$CAPTURE_FILE" "$$" capture 2>&1)" || die "not starting a capture: ${claim#ui-test: }"

real_repo=""
args=("$@")
for ((i = 0; i < ${#args[@]}; i++)); do
  [ "${args[$i]}" = "--real-repo" ] && real_repo="${args[$((i + 1))]:-}"
done
if [ -n "$real_repo" ]; then
  [ "$(current_agents_mode)" = "real" ] || die "a real run needs the daemon started with: stop.sh && start.sh --real-agents"
  real_repo="$(cd "$real_repo" && pwd)" || die "cannot open $real_repo"
  if ! listed project "path=$real_repo"; then
    ptest project create "$real_repo" >/dev/null || die "cannot add $real_repo as a project"
    echo "Added the project $real_repo to the test daemon"
  fi
  workspaces="$(workspace_ids "$real_repo")"
  if [ -z "$workspaces" ]; then
    ptest workspace create --isolation local --path "$real_repo" >/dev/null || die "cannot add a workspace for $real_repo"
    echo "Added a workspace for $real_repo"
    workspaces="$(workspace_ids "$real_repo")"
  fi
  # The driver opens this workspace by its id: a branch name can match another checkout's.
  [ -n "$workspaces" ] && [ "$(printf '%s\n' "$workspaces" | wc -l | tr -d ' ')" = "1" ] ||
    die "expected one test daemon workspace for $real_repo, found: ${workspaces:-none}"
  export UI_TEST_REAL_WORKSPACE_ID="$workspaces"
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
# exec: the driver keeps this process (pid and start time), so the capture claim above stays its own.
export PASEO_TEST_HOME="$TEST_HOME" PASEO_TEST_PORT="$TEST_PORT" PASEO_TEST_PLUGIN_ID="$PLUGIN_ID" \
  UI_TEST_FIXTURE_REPO="$FIXTURE_REPO" UI_TEST_SCREENS="$SCREENS_DIR" UI_TEST_ISOLATED_HOME="$ISOLATED_HOME"
exec "$NODE_BIN" "$HARNESS_DIR/driver.mjs" "$@"
