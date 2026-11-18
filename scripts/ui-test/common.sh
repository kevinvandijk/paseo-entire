# Shared settings for the UI test harness. Sourced by the other scripts, never run directly.
#
# Everything lives in its own Paseo home (default $HOME/.paseo-test) and talks to its own daemon
# on 127.0.0.1:$PASEO_TEST_PORT. Every paseo command here passes --home explicitly and runs with
# a clean environment, so it can never reach the regular daemon (~/.paseo, port 6767).

set -euo pipefail

TEST_HOME="${PASEO_TEST_HOME:-$HOME/.paseo-test}"
TEST_PORT="${PASEO_TEST_PORT:-6871}"
HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$HARNESS_DIR/../.." && pwd)"
PLUGIN_ID="${PASEO_TEST_PLUGIN_ID:-paseo-entire-ui-test}"

FAKE_DIR="$TEST_HOME/fake"
FIXTURES_DIR="$TEST_HOME/fixtures"
SCREENS_DIR="$TEST_HOME/screens"
FIXTURE_REPO="$FIXTURES_DIR/acme-api"
MODE_FILE="$FAKE_DIR/mode"
# The test daemon's own temporary directory, so nothing it creates or sweeps there (such as the
# plugin's paseo-entire-run-* output folders) is shared with the regular daemon.
TEST_TMP="$TEST_HOME/tmp"
# Set by start.sh: "fake" (fake agent homes, fake entire first on PATH) or "real".
AGENTS_FILE="$TEST_HOME/harness-agents"

die() {
  echo "ui-test: $*" >&2
  exit 1
}

# Refuse anything that could point at the regular daemon.
guard() {
  case "$TEST_HOME" in
    "" | "/" | "$HOME" | "$HOME/" | "$HOME/.paseo" | "$HOME/.paseo/"*) die "refusing to use $TEST_HOME as the test home" ;;
  esac
  [ "$TEST_PORT" != "6767" ] || die "refusing port 6767 (the regular daemon's port)"
  case "$TEST_PORT" in
    *[!0-9]* | "") die "PASEO_TEST_PORT must be a number" ;;
  esac
}
guard

PASEO_BIN="$(command -v paseo || true)"
NODE_BIN="$(command -v node || true)"
[ -n "$PASEO_BIN" ] || die "paseo is not on PATH"
[ -n "$NODE_BIN" ] || die "node is not on PATH"

SYSTEM_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# The PATH the test daemon gets. In fake mode the fake entire comes first, so the plugin's
# checks and reviews never reach the real Entire CLI.
daemon_path() {
  local base="$(dirname "$NODE_BIN"):$(dirname "$PASEO_BIN"):$SYSTEM_PATH"
  if [ "${1:-fake}" = "fake" ]; then
    echo "$FAKE_DIR/bin:$base"
  else
    echo "$base:$PATH"
  fi
}

# A clean environment: nothing from the calling shell (PASEO_HOME, agent session variables)
# reaches the test daemon or the CLI.
clean_env() {
  local mode="${1:-fake}"
  shift
  local extra=()
  if [ "$mode" = "fake" ]; then
    extra+=("CLAUDE_CONFIG_DIR=$FAKE_DIR/claude-home" "CODEX_HOME=$FAKE_DIR/codex-home")
  fi
  env -i \
    HOME="$HOME" USER="${USER:-$(id -un)}" LOGNAME="${LOGNAME:-$(id -un)}" SHELL="${SHELL:-/bin/zsh}" \
    LANG="${LANG:-en_US.UTF-8}" TMPDIR="$TEST_TMP" TERM="${TERM:-xterm-256color}" \
    PATH="$(daemon_path "$mode")" \
    PASEO_HOME="$TEST_HOME" \
    PASEO_NODE_ENV=development \
    ${extra[@]+"${extra[@]}"} \
    "$@"
}

current_agents_mode() {
  if [ -f "$AGENTS_FILE" ]; then cat "$AGENTS_FILE"; else echo fake; fi
}

# `paseo` against the test home only.
ptest() {
  clean_env "$(current_agents_mode)" "$PASEO_BIN" "$@" --home "$TEST_HOME"
}

listening_pid() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
}

test_daemon_pid() {
  [ -f "$TEST_HOME/paseo.pid" ] || return 0
  local pid
  pid="$(sed -n 's/.*"pid":\([0-9]*\).*/\1/p' "$TEST_HOME/paseo.pid" | head -1)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; fi
}

# The scratch repository's workspace id in the test daemon, if it has one.
fixture_workspace_id() {
  ptest workspace ls --json 2>/dev/null | "$NODE_BIN" -e '
    let text = ""; process.stdin.on("data", (chunk) => (text += chunk)).on("end", () => {
      const match = JSON.parse(text || "[]").find((workspace) => workspace.cwd === process.argv[1]);
      if (match) console.log(match.workspaceId);
    });' "$FIXTURE_REPO"
}

# One idle mock agent in the scratch repository's workspace, for /entire-review and the timeline row.
start_example_agent() {
  local workspace
  workspace="$(fixture_workspace_id)"
  if [ -n "$workspace" ]; then
    ptest agent run "Make list parsing trim its items." --provider mock/ten-second-stream --workspace "$workspace" --title "Example agent" --no-wait >/dev/null
  else
    ptest agent run "Make list parsing trim its items." --provider mock/ten-second-stream --cwd "$FIXTURE_REPO" --title "Example agent" --no-wait >/dev/null
  fi
}
