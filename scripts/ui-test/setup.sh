#!/usr/bin/env bash
# Creates the isolated test setup: the test home and its config, the fake Entire CLI and agents,
# a scratch git repository, then starts the test daemon and installs this working copy as a
# plugin there. Safe to run again; existing pieces are kept. It claims a new or empty folder as
# the test home (ownership marker) and refuses an existing folder that is not one.
#
# Usage: scripts/ui-test/setup.sh
source "$(dirname "$0")/common.sh"

helper marker-write "$TEST_HOME" || die "not setting up $TEST_HOME"
require_owned_home
helper safe-mkdir "$TEST_HOME" "$TEST_TMP" "$ISOLATED_HOME" "$RUN_DIR" "$PROCS_DIR" "$FAKE_DIR/bin" "$FAKE_DIR/agents" "$FAKE_DIR/lib" \
  "$FAKE_DIR/claude-home" "$FAKE_DIR/codex-home" "$FIXTURES_DIR" "$SCREENS_DIR"
chmod 700 "$TEST_HOME"

# Daemon config: loopback only, bundled web UI, plugins on, relay off, no agent providers that
# start real CLIs (only Paseo's development "mock" provider, enabled by PASEO_NODE_ENV).
if [ ! -f "$TEST_HOME/config.json" ]; then
  config="$(cat <<JSON
{
  "version": 1,
  "daemon": {
    "listen": "127.0.0.1:$TEST_PORT",
    "relay": { "enabled": false },
    "mcp": { "injectIntoAgents": false },
    "browserTools": { "enabled": false }
  },
  "features": { "webUi": { "enabled": true } },
  "pluginsEnabled": true,
  "agents": {
    "providers": {
      "claude": { "enabled": false },
      "codex": { "enabled": false },
      "copilot": { "enabled": false },
      "opencode": { "enabled": false },
      "pi": { "enabled": false },
      "omp": { "enabled": false },
      "mock-slow": { "enabled": false }
    }
  }
}
JSON
)"
  helper safe-write "$TEST_HOME" "$TEST_HOME/config.json" "$config"
  echo "Wrote $TEST_HOME/config.json (listen 127.0.0.1:$TEST_PORT)"
fi

# Fakes: copied (not linked) so their process names are entire, claude and codex.
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/harness.cjs" "$FAKE_DIR/lib/harness.cjs" 644
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/entire.cjs" "$FAKE_DIR/bin/entire" 755
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/review-gate.cjs" "$FAKE_DIR/bin/review-gate" 755
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/agent.cjs" "$FAKE_DIR/agents/claude" 755
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/agent.cjs" "$FAKE_DIR/agents/codex" 755
[ -f "$MODE_FILE" ] || helper safe-write "$TEST_HOME" "$MODE_FILE" "success"

# Scratch repository: a main branch and a feature branch with a change to review.
if [ ! -d "$FIXTURE_REPO/.git" ]; then
  # Files are written through the helper: every path is checked against the test home first.
  put() { helper safe-write "$TEST_HOME" "$FIXTURE_REPO/$1" "$2"; }
  helper safe-mkdir "$TEST_HOME" "$FIXTURE_REPO"
  g() { fixture_git -C "$FIXTURE_REPO" "$@"; }
  g init -q --template= -b main
  put README.md "$(printf '# acme/api\n\nA scratch repository for the Entire Reviews UI tests.\n')"
  put src/parser.ts "$(printf 'export function parseList(input: string): string[] {\n  return input.split(",");\n}\n')"
  put .entire/settings.json "$(printf '{\n  "review_profiles": {\n    "fake": { "reviewers": ["claude-code:model-a", "codex:model-b"] },\n    "quick": { "reviewers": ["claude-code:model-a"] }\n  }\n}\n')"
  g add -A && g commit -q -m "Initial commit"
  # Gives the repository the label acme/api; the .invalid host can never be reached.
  g remote add origin https://example.invalid/acme/api.git
  g switch -q -c feature/parser
  put src/parser.ts "$(printf 'export function parseList(input: string): string[] | undefined {\n  if (!input) return undefined;\n  return input.split(",").map((item) => item.trim());\n}\n')"
  put test/parser.test.ts "$(printf 'import { parseList } from "../src/parser";\n\nconsole.assert(parseList("a, b").length === 2);\n')"
  g add -A && g commit -q -m "Trim list items"
  echo "Created the scratch repository $FIXTURE_REPO"
fi

"$HARNESS_DIR/start.sh"

if ! ptest plugin ls --json 2>/dev/null | grep -q "\"$PLUGIN_ID\""; then
  ptest plugin install "$REPO_DIR" --id "$PLUGIN_ID"
fi

if ! ptest project ls --json 2>/dev/null | grep -q "$FIXTURE_REPO"; then
  ptest project create "$FIXTURE_REPO" >/dev/null
  echo "Added the project $FIXTURE_REPO"
fi

if ! ptest agent ls --json 2>/dev/null | grep -q '"Example agent"'; then
  start_example_agent
  echo "Started the mock agent \"Example agent\""
fi

echo
"$HARNESS_DIR/status.sh"
