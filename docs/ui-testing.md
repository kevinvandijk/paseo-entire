# UI testing with an isolated Paseo daemon

`scripts/ui-test/` runs a second Paseo daemon used only for testing this plugin, and a Playwright
driver that clicks through its web UI and screenshots every state of the plugin: at desktop and
phone width, in light and dark theme. Reviews are scripted with a fake Entire CLI and fake
reviewer processes, so every state can be reproduced in a few minutes without real agents.

## Isolation

The test daemon never touches a regular Paseo setup:

- Its own home, `$HOME/.paseo-test` (override with `PASEO_TEST_HOME`). The scripts refuse
  `~/.paseo` and port 6767.
- It listens on `127.0.0.1:6871` only (override with `PASEO_TEST_PORT`); the relay is off, so it
  never shows up as a host in a Paseo app.
- Every `paseo` command passes `--home` and runs with a clean environment (`env -i` plus `HOME`,
  `USER`, `PATH` and the like), so variables such as `PASEO_HOME` from the calling shell cannot
  leak in. Its `TMPDIR` is `<test home>/tmp`, so the plugin's temporary output folders are not
  shared with the regular daemon.
- It is a plain background process started by `paseo daemon start --home`, with its pid file and
  log in the test home. No launchd agent or login item.
- No real agent providers: Claude Code, Codex and the others are disabled. Its only provider is
  Paseo's development `mock` provider (enabled by `PASEO_NODE_ENV=development`), which writes
  nothing outside the test home and uses no account.
- In the default (fake) mode the daemon's `CLAUDE_CONFIG_DIR` and `CODEX_HOME` point to fake
  folders in the test home, and the fake `entire` comes first on its `PATH`, so the plugin reads
  and runs only fakes.
- The plugin is installed from this working copy under its own id, `paseo-entire-ui-test`.

It runs as your user. On start Paseo checks its bundled agent skills in `~/.claude/skills`,
`~/.agents/skills` and `~/.codex/skills`; it only repairs them when they differ from its bundle,
which does not happen when the regular daemon runs the same Paseo version.

## Requirements

- The Paseo CLI (0.15.0 or later) and Node.js on `PATH`, and git.
- Playwright's Chromium: `npm install` installs the `playwright` package (pinned to 1.64.1,
  Chromium build 1248) without downloading browsers. It uses a Chromium already in the Playwright
  cache (`~/Library/Caches/ms-playwright` on macOS, `~/.cache/ms-playwright` on Linux). Without
  one, run `npx playwright install chromium`.

## Setup and use

```bash
scripts/ui-test/setup.sh        # test home, config, fakes, scratch repo, daemon, plugin, mock agent
scripts/ui-test/screenshot.sh   # every state, from a reset (about 5 minutes)
scripts/ui-test/status.sh       # pid, web UI address, plugin status
scripts/ui-test/stop.sh         # stop the daemon and any fake processes
scripts/ui-test/start.sh        # start it again
```

`setup.sh` is safe to rerun. It creates a scratch repository, `<test home>/fixtures/acme-api`,
with a `feature/parser` branch to review, adds it as a project and starts an idle mock agent in
it. After changing the plugin, reload it with
`paseo plugin reload paseo-entire-ui-test --home "$HOME/.paseo-test"`. The web UI is at
`http://127.0.0.1:6871/` for trying things by hand.

Screenshots go to `<test home>/screens`, named `<state>--<view>.png`, where the view is
`desktop-light`, `desktop-dark`, `phone-light` or `phone-dark`. On a phone the panel covers the
chat, so states with a timeline row also have a `<state>-chat--phone-*.png`.

A full run first clears the plugin's settings and run history in the test daemon and recreates
the mock agent, then goes through these states:

| State | What it shows |
| --- | --- |
| `panel-setup` | The panel before the repository is set up |
| `settings` | The add-repository form (custom command, status command, marker), saved, and the list |
| `panel-ready` | Checks passed, gate status |
| `reviewing`, `judging`, `complete` | A slow review started with `/entire-review`, in the panel and the agent's timeline row |
| `timeline-details` | The timeline row expanded |
| `send-findings` | The send-findings dialog |
| `reviewer-failed`, `reviewer-unrecorded` | A failed reviewer, and one Entire did not record |
| `stop` | A hanging review, the stop confirmation, and the stopped result |
| `outside-paseo` | A review started from a terminal, while it runs and after |
| `history` | The history list |

Run part of it with `--states a,b` (the repository must then already be set up) and limit the
views with `--views desktop-light,phone-dark`. When the app crashes or a dialog does not open,
the driver screenshots that, reloads, carries on, lists the problems at the end and exits with
status 2.

## The fakes

`setup.sh` installs these into `<test home>/fake`; they are only ever configured in the test
daemon.

- `bin/entire` (`fake/entire.cjs`): answers `entire version`, `status`, `review --list`,
  `session list --json` and `review --findings`, and plays `entire review` like Entire CLI 0.13:
  a header, silence while reviewers run, every reviewer section, the counts line, "Generating
  final report", the verdict, "Review complete." and a findings handle. It writes the review
  manifest in the repository's git folder.
- `agents/claude` and `agents/codex` (`fake/agent.cjs`): short-lived reviewer and judge
  processes with real-looking command lines. A reviewer writes Entire's session state and a
  Claude Code transcript or Codex rollout with a few tool calls, in the fake agent homes.
- `bin/review-gate` (`fake/review-gate.cjs`): the custom command. `run` wraps the fake
  `entire review` with a round marker; `status` prints the gate's state as JSON.

The review's mode comes from `<test home>/fake/mode` (the driver sets it per state), or
`FAKE_REVIEW_MODE`: `success`, `fail` (the Codex reviewer fails), `unrecorded` (it is missing
from Entire's manifest), `slow` (about a minute of reviewing, half a minute of judging) or `hang`
(reviewers never finish, to test Stop). Every fake exits within 15 minutes.

## A real review

To check the UI with real Entire output once, restart the daemon with the real `PATH` and agent
homes, and pass a checkout that has Entire set up:

```bash
scripts/ui-test/stop.sh && scripts/ui-test/start.sh --real-agents
scripts/ui-test/screenshot.sh --views desktop-light,phone-light \
  --real-repo /path/to/checkout --profile <entire profile>
```

This adds the checkout as a project in the test daemon, sets it up in profile mode and starts
one review from the panel, screenshotting it until it ends (`real-*.png`). The reviewers are
real: they use your Claude Code and Codex accounts, write their usual session files under
`~/.claude` and `~/.codex`, and Entire writes its hooks and metadata in that checkout. Restart
with `start.sh` (no flag) before the scripted states again.

## What it creates

- The test home (`$HOME/.paseo-test`): `config.json`, `paseo.pid`, `daemon.log`,
  `terminal-worker.log`, the daemon's identity and data (`server-id`, `daemon-keypair.json`,
  `local-credential`, `cli-client-id`, `agents/`, `projects/`, `creations/`, `schedules/`,
  `runtime/`, `terminal-worker/`, `models/`, `plugin-settings/`), `tmp/`, `harness-agents`,
  `fake/`, `fixtures/acme-api/` and `screens/`.
- Processes: the test daemon ("Paseo Supervisor" and "Paseo Daemon" with their workers and the
  plugin's subprocess), fake review processes from `<test home>/fake/` while a review runs, and
  a headless Chromium while `screenshot.sh` runs.
- In this repository: only `node_modules/playwright` and `node_modules/playwright-core` (dev
  dependencies; not in the published package, whose `files` list leaves out `scripts/`).

Nothing else is written outside the test home, except by a real review (see above).

## Removing it

```bash
scripts/ui-test/remove.sh --yes
```

This stops the test daemon and the fake processes and deletes the test home. By hand:

1. `paseo daemon stop --home "$HOME/.paseo-test"`, then check with
   `pgrep -fl "$HOME/.paseo-test"` that nothing is left (kill what is).
2. `rm -rf "$HOME/.paseo-test"`.
3. Optionally `npm uninstall playwright` here, and if you downloaded a browser only for this,
   delete its folder from the Playwright cache (for example
   `~/Library/Caches/ms-playwright/chromium_headless_shell-1248`). The harness itself never
   downloads one.

The regular daemon, `~/.paseo` and its plugins are never touched.
