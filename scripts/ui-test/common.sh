# Shared settings for the UI test harness. Sourced by the other scripts, never run directly.
#
# Everything lives in its own Paseo home (default $HOME/.paseo-test) and talks to its own daemon
# on 127.0.0.1:$PASEO_TEST_PORT. The home is resolved canonically, may not be or contain the
# user's own setup, and must carry this harness's ownership marker before anything reuses or
# deletes it. Every paseo command passes --home explicitly and runs with a clean environment and
# its own HOME inside the test home, so it can never reach the regular daemon (~/.paseo, 6767)
# or the user's agent folders.

set -euo pipefail

die() {
  echo "ui-test: $*" >&2
  exit 1
}

HARNESS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$HARNESS_DIR/../.." && pwd)"
PASEO_BIN="$(command -v paseo || true)"
NODE_BIN="$(command -v node || true)"
[ -n "$PASEO_BIN" ] || die "paseo is not on PATH"
[ -n "$NODE_BIN" ] || die "node is not on PATH"

helper() {
  "$NODE_BIN" "$HARNESS_DIR/helper.cjs" "$@"
}

# Every check here fails explicitly: these scripts may be sourced in a context where `set -e` is
# off (bash 4 and later ignore it inside `source file && ...`), and a guard must still stop them.
REAL_HOME="$(helper canonical "$HOME")" || die "cannot resolve HOME ($HOME)"
TEST_HOME="$(helper canonical "${PASEO_TEST_HOME:-$REAL_HOME/.paseo-test}")" || die "cannot resolve the test home"
[ -n "$REAL_HOME" ] && [ -n "$TEST_HOME" ] || die "cannot resolve HOME or the test home"
TEST_PORT="${PASEO_TEST_PORT:-6871}"
PLUGIN_ID="${PASEO_TEST_PLUGIN_ID:-paseo-entire-ui-test}"

case "$TEST_PORT" in
  "" | *[!0-9]*) die "PASEO_TEST_PORT must be a number" ;;
esac
[ "${#TEST_PORT}" -le 10 ] || die "PASEO_TEST_PORT is too long"
# As a number, so "06767" is port 6767 (10# keeps bash from reading leading zeros as octal).
TEST_PORT="$((10#$TEST_PORT))"
[ "$TEST_PORT" -ge 1024 ] && [ "$TEST_PORT" -le 65535 ] || die "PASEO_TEST_PORT must be between 1024 and 65535"
[ "$TEST_PORT" != "6767" ] || die "refusing port 6767 (the regular daemon's port)"
[[ "$PLUGIN_ID" =~ ^[a-z][a-z0-9-]{0,62}$ ]] || die "PASEO_TEST_PLUGIN_ID must be lowercase letters, digits and dashes"

# The test home may not be, contain or sit inside the user's own setup or this repository.
helper guard-home "$TEST_HOME" \
  --not-containing "$REAL_HOME" "$REAL_HOME/Library" "$REAL_HOME/.config" \
  --not-within "$REAL_HOME/.paseo" "${PASEO_HOME:-$REAL_HOME/.paseo}" "$REAL_HOME/.claude" "$REAL_HOME/.codex" \
  "$REAL_HOME/.agents" "$REAL_HOME/Library" "$REPO_DIR" >/dev/null || die "not using $TEST_HOME as the test home"

FAKE_DIR="$TEST_HOME/fake"
FIXTURES_DIR="$TEST_HOME/fixtures"
SCREENS_DIR="$TEST_HOME/screens"
FIXTURE_REPO="$FIXTURES_DIR/acme-api"
MODE_FILE="$FAKE_DIR/mode"
# The test daemon's own HOME and temporary folder: Paseo's start-up skill check, git and the
# plugin's temporary output folders never reach the user's.
ISOLATED_HOME="$TEST_HOME/home"
TEST_TMP="$TEST_HOME/tmp"
RUN_DIR="$TEST_HOME/run"
CAPTURE_FILE="$RUN_DIR/capture.json"
# Held by start.sh, and by remove.sh through the deletion: a start never launches into a home
# that is being removed.
START_LOCK="$RUN_DIR/start.lock.json"
PROCS_DIR="$RUN_DIR/procs"
# Set by start.sh: "fake" (fake agent homes, fake entire first on PATH) or "real".
AGENTS_FILE="$TEST_HOME/harness-agents"
# Real-agents mode only: a wrapper `entire` that gives the real Entire CLI (and so its reviewers
# and judge) the user's HOME; the daemon itself keeps the isolated one.
REAL_BIN="$TEST_HOME/real/bin"

SYSTEM_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"

require_owned_home() {
  helper marker-check "$TEST_HOME" >/dev/null || die "refusing to touch $TEST_HOME"
  # A pid file that is a symlink or a hard link could point paseo, or a stop, at another daemon
  # (the regular one): nothing goes on until it is a plain file of this test home.
  helper pidfile-check "$TEST_HOME" >/dev/null || die "refusing $TEST_HOME/paseo.pid: it is not a regular file of the test home; check what it points to and remove it"
}

# The PATH the test daemon gets. In fake mode the fake entire comes first, so the plugin's
# checks and reviews never reach the real Entire CLI. In real mode the wrapper comes first, and
# the user's PATH follows so Entire finds the claude and codex programs.
daemon_path() {
  local base
  base="$(dirname "$NODE_BIN"):$(dirname "$PASEO_BIN"):$SYSTEM_PATH"
  if [ "${1:-fake}" = "fake" ]; then
    echo "$FAKE_DIR/bin:$base"
  else
    echo "$REAL_BIN:$base:$PATH"
  fi
}

# A clean environment: nothing from the calling shell (PASEO_HOME, GIT_DIR, agent session
# variables) reaches the test daemon or the CLI. HOME is the isolated one in both modes, and git
# reads no user or system config. In fake mode the agent homes are fakes in the test home; in
# real mode they are the user's, for the plugin to read reviewers' session files and Codex's trust
# settings (it never writes there), while only the wrapper `entire` hands the real HOME on.
clean_env() {
  local mode="${1:-fake}"
  shift
  local agent_homes=("CLAUDE_CONFIG_DIR=$FAKE_DIR/claude-home" "CODEX_HOME=$FAKE_DIR/codex-home")
  # Fake mode only: the plugin's fault injection for the failure scenarios (see
  # server/test-faults.ts). The file exists only while the driver injects a fault.
  local faults=("PASEO_ENTIRE_UI_TEST_FAULTS=$FAKE_DIR/faults.json")
  if [ "$mode" = "real" ]; then
    agent_homes=("CLAUDE_CONFIG_DIR=$REAL_HOME/.claude" "CODEX_HOME=$REAL_HOME/.codex")
    faults=()
  fi
  env -i \
    HOME="$ISOLATED_HOME" USER="${USER:-$(id -un)}" LOGNAME="${LOGNAME:-$(id -un)}" SHELL=/bin/sh \
    LANG="${LANG:-en_US.UTF-8}" TMPDIR="$TEST_TMP" TERM="${TERM:-xterm-256color}" \
    PATH="$(daemon_path "$mode")" \
    PASEO_HOME="$TEST_HOME" \
    PASEO_NODE_ENV=development \
    GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    "${agent_homes[@]}" \
    ${faults[@]+"${faults[@]}"} \
    "$@"
}

current_agents_mode() {
  if [ -f "$AGENTS_FILE" ] && [ "$(cat "$AGENTS_FILE")" = "real" ]; then echo real; else echo fake; fi
}

# `paseo` against the test home only, in the mode the running daemon was started with.
ptest() {
  ptest_mode "$(current_agents_mode)" "$@"
}

# `paseo` against the test home in a given mode (start.sh passes its own, not the saved one).
ptest_mode() {
  local mode="$1"
  shift
  clean_env "$mode" "$PASEO_BIN" "$@" --home "$TEST_HOME"
}

# git for the scratch repositories: no user or system config, no hooks, no templates, and no
# GIT_* variables from the calling shell.
fixture_git() {
  env -i HOME="$ISOLATED_HOME" PATH="$SYSTEM_PATH" GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null \
    git -c core.hooksPath=/dev/null -c user.name="UI test" -c user.email="ui-test@example.com" \
    -c commit.gpgsign=false -c init.templateDir= "$@"
}

listening_pid() {
  lsof -nP -iTCP:"$1" -sTCP:LISTEN -t 2>/dev/null | head -1 || true
}

# The test daemon's verified state: "running <pid>" (its pid file matches a live process started
# at that time), "stopped" (no live process behind the pid file, and nothing answers on the port
# as this daemon), or "unknown <reason>" when either cannot be checked.
test_daemon_state() {
  helper daemon-state "$TEST_HOME" "$TEST_PORT" 2>/dev/null || echo "unknown the state check itself failed"
}

# What to tell the person when the test daemon's state is unknown.
unknown_daemon_message() {
  echo "cannot verify whether the test daemon is running: ${1#unknown }. Check it with \"paseo daemon status --home $TEST_HOME\"; if it runs, stop it with \"paseo daemon stop --home $TEST_HOME\"; then run this again"
}

# A process record's state: "alive <pid>", "gone" or "unknown" (verified by pid and start time,
# and by the record's own location: under the test home, no symlinked folders).
record_state() {
  helper proc-state "$TEST_HOME" "$1" 2>/dev/null || echo unknown
}

# The running screenshot capture's pid, verified by its start time (empty when gone or unknown;
# see capture_state).
capture_pid() {
  local state
  state="$(record_state "$CAPTURE_FILE")"
  case "$state" in alive\ *) echo "${state#alive }" ;; esac
}

# The capture record's state, from the record check itself: a missing record is "gone", and one
# that is not a plain file of the test home (a dangling symlink, say) is "unknown".
capture_state() {
  record_state "$CAPTURE_FILE"
}

# Records of fake review processes, one line each: "alive <pid> <file>" or "unknown <file>"
# (ps could not answer, an unreadable record, or one not under the test home). Records of
# processes that are gone are deleted. A folder that cannot be listed gives "unknown <folder>":
# never an empty answer that would pass for "nothing runs".
fake_records() {
  local scan
  scan="$(helper proc-scan "$TEST_HOME" "$PROCS_DIR" --clean 2>/dev/null)" || { echo "unknown $PROCS_DIR"; return 0; }
  [ -z "$scan" ] || printf '%s\n' "$scan"
}

# The same records, read only: nothing is deleted (for status.sh). Gone records are left out.
fake_records_readonly() {
  local scan
  scan="$(helper proc-scan "$TEST_HOME" "$PROCS_DIR" 2>/dev/null)" || { echo "unknown $PROCS_DIR"; return 0; }
  [ -z "$scan" ] || printf '%s\n' "$scan" | awk '$1 != "gone"'
}

# Pids of fake review processes this harness recorded and that still run (verified).
owned_fake_pids() {
  fake_records | awk '$1 == "alive" { print $2 }'
}

# Records whose process the harness could not check.
unknown_records() {
  fake_records | awk '$1 == "unknown" { print $2 }'
  [ "$(capture_state)" != "unknown" ] || echo "$CAPTURE_FILE"
}

# Waits up to $2 seconds (elapsed time; one check can take up to 5 s past it) for the process
# recorded in $1 to end: by its recorded identity (pid and start time), so a reused pid does not
# count as the process still running. Prints "alive" or "unknown" when it did not end in time,
# nothing when it did.
wait_record_gone() {
  local record="$1" seconds="$2" deadline state
  deadline=$(($(date +%s) + seconds))
  while :; do
    state="$(record_state "$record")"
    [ "$state" = "gone" ] && return 0
    [ "$(date +%s)" -lt "$deadline" ] || break
    sleep 0.25
  done
  echo "${state%% *}"
}

# Whether the test daemon's `<kind> ls --json` has an entry whose fields equal the given values
# exactly (field=value ...). The list is read in full and must succeed: a failed or unreadable
# list stops the script instead of passing for "not there".
listed() {
  local kind="$1" json status=0
  shift
  json="$(ptest "$kind" ls --json 2>/dev/null)" || die "cannot list the test daemon's ${kind}s"
  printf '%s' "$json" | helper json-has "$@" || status=$?
  case "$status" in
    0) return 0 ;;
    1) return 1 ;;
    *) die "cannot read the test daemon's $kind list" ;;
  esac
}

# The ids of the test daemon's workspaces whose folder is exactly $1, one per line.
workspace_ids() {
  local json
  json="$(ptest workspace ls --json 2>/dev/null)" || die "cannot list the test daemon's workspaces"
  printf '%s' "$json" | helper json-pick workspaceId "cwd=$1" || die "cannot read the test daemon's workspace list"
}

fixture_workspace_id() {
  workspace_ids "$FIXTURE_REPO" | head -1
}

# One idle mock agent in the scratch repository's workspace, for /entire-review and the timeline row.
start_example_agent() {
  local workspace
  # A failed lookup stops here: --cwd (which may create a workspace) is only for one not there.
  workspace="$(fixture_workspace_id)" || return 1
  if [ -n "$workspace" ]; then
    ptest agent run "Make list parsing trim its items." --provider mock/ten-second-stream --workspace "$workspace" --title "Example agent" --no-wait >/dev/null
  else
    ptest agent run "Make list parsing trim its items." --provider mock/ten-second-stream --cwd "$FIXTURE_REPO" --title "Example agent" --no-wait >/dev/null
  fi
}
