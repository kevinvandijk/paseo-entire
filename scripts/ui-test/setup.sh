#!/usr/bin/env bash
# Creates the isolated test setup: the test home and its config, the fake Entire CLI and agents,
# a scratch git repository, then starts the test daemon and installs this working copy as a
# plugin there. Safe to run again; existing pieces are kept. It claims a new or empty folder as
# the test home (ownership marker) and refuses an existing folder that is not one.
#
# Usage: scripts/ui-test/setup.sh   (run it directly; sourcing it is not supported)
source "$(dirname "${BASH_SOURCE[0]}")/common.sh"

helper marker-write "$TEST_HOME" || die "not setting up $TEST_HOME"
require_owned_home
helper safe-mkdir "$TEST_HOME" "$TEST_TMP" "$ISOLATED_HOME" "$RUN_DIR" "$PROCS_DIR" "$FAKE_DIR/bin" "$FAKE_DIR/agents" "$FAKE_DIR/lib" \
  "$FAKE_DIR/claude-home" "$FAKE_DIR/codex-home" "$FIXTURES_DIR" "$SCREENS_DIR" || die "cannot create the test home's folders safely"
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
  helper safe-write "$TEST_HOME" "$TEST_HOME/config.json" "$config" || die "cannot write $TEST_HOME/config.json safely"
  echo "Wrote $TEST_HOME/config.json (listen 127.0.0.1:$TEST_PORT)"
fi

# Fakes: copied (not linked) so their process names are entire, claude and codex.
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/harness.cjs" "$FAKE_DIR/lib/harness.cjs" 644 || die "cannot install the fakes safely"
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/entire.cjs" "$FAKE_DIR/bin/entire" 755 || die "cannot install the fakes safely"
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/review-gate.cjs" "$FAKE_DIR/bin/review-gate" 755 || die "cannot install the fakes safely"
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/agent.cjs" "$FAKE_DIR/agents/claude" 755 || die "cannot install the fakes safely"
helper safe-copy "$TEST_HOME" "$HARNESS_DIR/fake/agent.cjs" "$FAKE_DIR/agents/codex" 755 || die "cannot install the fakes safely"
[ -f "$MODE_FILE" ] || helper safe-write "$TEST_HOME" "$MODE_FILE" "success" || die "cannot write $MODE_FILE safely"

# Scratch repository: a main branch and a feature branch with a change to review. It counts as
# done once its last commit is in (a marker). Setup creates it when it is missing, and starts it
# over only when it can tell it stopped before its first commit with nothing but its own files;
# anything else is kept, never deleted, and setup says how to recover.
FIXTURE_READY="$FIXTURES_DIR/.acme-api-ready"
fixture_state() {
  if [ -f "$FIXTURE_READY" ]; then
    if [ -d "$FIXTURE_REPO/.git" ]; then echo ready; elif [ -e "$FIXTURE_REPO" ]; then echo unclear; else echo missing; fi
    return
  fi
  [ -e "$FIXTURE_REPO" ] || { echo missing; return; }
  [ -d "$FIXTURE_REPO/.git" ] || { echo unclear; return; }
  local ahead changes
  # From before the marker: done when feature/parser is one commit ahead of main.
  ahead="$(fixture_git -C "$FIXTURE_REPO" rev-list --count main..feature/parser 2>/dev/null)" && [ "$ahead" = "1" ] && { echo complete; return; }
  if ! fixture_git -C "$FIXTURE_REPO" rev-parse -q --verify HEAD >/dev/null 2>&1; then
    changes="$(fixture_git -C "$FIXTURE_REPO" status --porcelain --untracked-files=all 2>/dev/null)" || { echo unclear; return; }
    if printf '%s\n' "$changes" | awk 'NF { $1 = ""; sub(/^ /, ""); print }' | grep -qvxE 'README\.md|src/parser\.ts|\.entire/settings\.json'; then
      echo unclear
    else
      echo interrupted
    fi
    return
  fi
  echo unclear
}
fixture="$(fixture_state)"
case "$fixture" in
  ready) ;;
  complete) helper safe-write "$TEST_HOME" "$FIXTURE_READY" "complete" || die "cannot write $FIXTURE_READY safely" ;;
  unclear)
    die "$FIXTURE_REPO exists, but setup cannot tell it is a complete scratch repository, so it keeps it. To have setup create it again, move it away or delete it (and $FIXTURE_READY), then run setup.sh again"
    ;;
esac
if [ "$fixture" = "missing" ] || [ "$fixture" = "interrupted" ]; then
  # A marker without its checkout says nothing any more; it is written again at the end.
  helper remove-inside "$TEST_HOME" "$FIXTURE_READY" || die "cannot remove $FIXTURE_READY"
  if [ "$fixture" = "interrupted" ]; then
    helper remove-inside "$TEST_HOME" "$FIXTURE_REPO" || die "cannot remove the unfinished $FIXTURE_REPO"
    echo "Removed the scratch repository a setup left before its first commit; creating it again"
  fi
  # Files are written through the helper: every path is checked against the test home first.
  put() { helper safe-write "$TEST_HOME" "$FIXTURE_REPO/$1" "$2" || die "cannot write $FIXTURE_REPO/$1 safely"; }
  helper safe-mkdir "$TEST_HOME" "$FIXTURE_REPO" || die "cannot create $FIXTURE_REPO safely"
  g() { fixture_git -C "$FIXTURE_REPO" "$@" || die "git $* failed in $FIXTURE_REPO"; }
  g init -q --template= -b main
  put README.md "$(printf '# acme/api\n\nA scratch repository for the Entire Reviews UI tests.\n')"
  put src/parser.ts "$(printf 'export function parseList(input: string): string[] {\n  return input.split(",");\n}\n')"
  put .entire/settings.json "$(printf '{\n  "review_profiles": {\n    "fake": { "reviewers": ["claude-code:model-a", "codex:model-b"] },\n    "quick": { "reviewers": ["claude-code:model-a"] }\n  }\n}\n')"
  g add -A
  g commit -q -m "Initial commit"
  # Gives the repository the label acme/api; the .invalid host can never be reached.
  g remote add origin https://example.invalid/acme/api.git
  g switch -q -c feature/parser
  put src/parser.ts "$(printf 'export function parseList(input: string): string[] | undefined {\n  if (!input) return undefined;\n  return input.split(",").map((item) => item.trim());\n}\n')"
  put test/parser.test.ts "$(printf 'import { parseList } from "../src/parser";\n\nconsole.assert(parseList("a, b").length === 2);\n')"
  g add -A
  g commit -q -m "Trim list items"
  helper safe-write "$TEST_HOME" "$FIXTURE_READY" "complete" || die "cannot write $FIXTURE_READY safely"
  echo "Created the scratch repository $FIXTURE_REPO"
fi

"$HARNESS_DIR/start.sh" || die "the test daemon did not start"

# Exact lookups in the full JSON lists (see listed in common.sh).
if ! listed plugin "id=$PLUGIN_ID"; then
  ptest plugin install "$REPO_DIR" --id "$PLUGIN_ID" || die "cannot install the plugin in the test daemon"
fi

if ! listed project "path=$FIXTURE_REPO"; then
  ptest project create "$FIXTURE_REPO" >/dev/null || die "cannot add the scratch repository as a project"
  echo "Added the project $FIXTURE_REPO"
fi

if ! listed agent "name=Example agent" "cwd=$FIXTURE_REPO"; then
  start_example_agent || die "cannot start the mock agent"
  echo "Started the mock agent \"Example agent\""
fi

echo
"$HARNESS_DIR/status.sh"
