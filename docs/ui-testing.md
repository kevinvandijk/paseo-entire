# UI testing with an isolated Paseo daemon

`scripts/ui-test/` runs a second Paseo daemon used only for testing this plugin, and a Playwright
driver that clicks through its web UI and screenshots every state of the plugin: at desktop and
phone width, in light and dark theme. Reviews are scripted with a fake Entire CLI and fake
reviewer processes, so every state can be reproduced in a few minutes without real agents.

## Isolation

The test daemon never touches a regular Paseo setup or your agent folders:

- Its own home, `$HOME/.paseo-test` (override with `PASEO_TEST_HOME`). The path is resolved
  canonically (symlinks, `.` and `..`); the scripts refuse a home that is, contains or sits inside
  `~/.paseo` (or `$PASEO_HOME`), `~/.claude`, `~/.codex`, `~/.agents`, `~/Library`, your home
  folder itself or this repository.
- `setup.sh` claims only a new or empty folder, by writing an ownership marker
  (`.paseo-entire-ui-test`, naming the folder). Every other script, and every fake, refuses a
  folder without the marker, so nothing is reused or deleted that the harness did not create.
- It listens on `127.0.0.1:6871` only (override with `PASEO_TEST_PORT`; 6767 is refused); the
  relay is off, so it never shows up as a host in a Paseo app. `start.sh` reads the listen
  address from its config and, like `screenshot.sh` and the driver, checks that the port answers
  with the test home's own server id before using it.
- Every `paseo` command passes `--home` and runs with a clean environment (`env -i`), so
  variables such as `PASEO_HOME` or `GIT_DIR` from the calling shell cannot leak in. Its `HOME` is
  `<test home>/home`: Paseo's start-up check of its bundled agent skills, and anything else that
  looks in the home folder, stays there. Its `TMPDIR` is `<test home>/tmp`, and git reads no user
  or system config (`GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1`).
- It is a plain background process started by `paseo daemon start --home`, with its pid file and
  log in the test home. No launchd agent or login item.
- No real agent providers: Claude Code, Codex and the others are disabled. Its only provider is
  Paseo's development `mock` provider (enabled by `PASEO_NODE_ENV=development`), which writes
  nothing outside the test home and uses no account.
- The daemon's `CLAUDE_CONFIG_DIR` and `CODEX_HOME` point to fake folders in the test home, and
  the fake `entire` comes first on its `PATH`, so the plugin reads and runs only fakes.
- The plugin is installed from this working copy under its own id, `paseo-entire-ui-test`.
- Every file the harness creates, changes or deletes is checked right before: it must lie under
  the canonical test home, and no existing path component below it (the file included) may be a
  symlink. A symlinked `plugin-settings`, agent home or `run/procs` cannot redirect a write or a
  deletion elsewhere.
- Processes are tracked, not searched for: the fakes and the screenshot driver record their pid
  and start time (as `ps` prints it with `LC_ALL=C TZ=UTC`) in `<test home>/run/`; a process that
  cannot be recorded does not run. `stop.sh` signals only a process whose start time still matches,
  checked again right before each signal, and only ever sends SIGTERM: a process still there after
  the wait is reported with its pid and how to stop it by hand, and `stop.sh` exits non-zero. A
  record that cannot be checked is kept and reported, and `remove.sh` refuses to delete anything
  while one exists.
- The test daemon's state is one of three, each verified: running (its pid file, a plain file of
  the test home, names a live process started no later than the pid lock, and what listens on the
  test port is that process or its child and answers with the test home's server id), stopped (no live process behind the pid file, and on the
  listener the test home's config names, the connection is refused or another server answers),
  or unknown (anything that cannot be checked: the pid file, `ps` failing or writing to stderr,
  a config that cannot be read or names another port than the requested one, an answer that is
  not valid JSON, has no server id or never finishes, or a test home without a server id to
  compare an answer with). `start.sh`, `stop.sh` and `remove.sh` refuse while it is unknown and
  say what could not be checked; `remove.sh` deletes the test home only after a verified stop.
- Ports are read as numbers before any check, so `PASEO_TEST_PORT=06767` is refused like 6767.
  Every safety step in the scripts fails explicitly, so none of them depends on `set -e`.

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
it. It never deletes or rebuilds that repository: when one is there that it did not finish (an
interrupted setup, or one changed since), it stops and prints what to remove by hand before
running it again. After changing the plugin, reload it in the test home you use:
`paseo plugin reload paseo-entire-ui-test --home "${PASEO_TEST_HOME:-$HOME/.paseo-test}"`. The web
UI is at `http://127.0.0.1:${PASEO_TEST_PORT:-6871}/` for trying things by hand; `status.sh` prints
the address in use. Run the scripts directly; sourcing them is not supported.

Screenshots go to `<test home>/screens`, named `<state>--<view>.png`, where the view is
`desktop-light`, `desktop-dark`, `phone-light` or `phone-dark`. On a phone the panel covers the
chat, so states with a timeline row also have a `<state>-chat--phone-*.png`.

A full run first clears the plugin's settings and run history in the test daemon and recreates
the mock agent (each deleted path is checked to lie inside the test home), then goes through
these states:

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
| `remove-dialog` | The remove-repository confirmation, opened and cancelled |

Every dialog (send findings, stop, remove) is opened in the phone views too: on phones Paseo
renders dialogs outside the plugin's own React tree, which once crashed the app.

Run part of it with `--states a,b` (the repository must then already be set up) and limit the
views with `--views desktop-light,phone-dark`. When the app crashes or a dialog does not open,
the driver screenshots that, reloads, carries on, lists the problems at the end and exits with
status 2.

### Error states (opt-in)

`--states failure-states` renders the panel's error states into `screens/failure-states/`; a full
run leaves them out. It needs a set-up repository with at least one finished review.

| State | What it shows |
| --- | --- |
| `failure-setup` | "Setup not checked" with Try again (`setup-not-checked`), and a failed re-check over a kept result (`setup-refresh-failed`) |
| `failure-gate` | The gate card's error with Try again (`gate-unavailable`), and a failed refresh under a kept result (`gate-refresh-failed`) |
| `failure-judge-finished` | The timeline row's "Judge: …, finished" while a slow status command keeps the run finishing |
| `failure-send` | The send dialog: a failed preview, "Composing the message…", a stale preview after a note change, and a run that is gone |
| `failure-results` | A done run whose full output fails to load or is gone, and a failed run whose output fails to load |

The plugin's own RPC errors cannot come from the fakes, so for these the harness uses one
test-only hook in the plugin (`server/test-faults.ts`): in fake mode `start.sh` gives the test
daemon `PASEO_ENTIRE_UI_TEST_FAULTS`, naming `<test home>/fake/faults.json`. The driver writes
that file per state; each entry, keyed by RPC name, makes that RPC wait and/or return a typed
error. The driver clears the file when it ends.

The hook ships with the plugin, so it does nothing unless the daemon runs on a harness test home:
the variable must name exactly `<PASEO_HOME>/fake/faults.json`, `PASEO_HOME` must hold the
harness's ownership marker for itself (with no removal begun), and `fake` must be a real folder.
It reads the marker and the faults file only as regular files with one link, of at most 4 KiB and
64 KiB, opened without following a symlink or blocking, and reads them again only when they
change. A missing, oversized or unusable file injects nothing.

## The fakes

`setup.sh` installs these into `<test home>/fake`; they are only ever configured in the test
daemon.

Each fake first checks that it runs from a test home with the ownership marker, that the
checkout it acts on lies under `<test home>/fixtures`, and that every file it writes lies inside
the test home (`fake/harness.cjs`); otherwise it exits without writing anything.

- `bin/entire` (`fake/entire.cjs`): answers `entire version`, `status`, `review --list`,
  `session list --json` and `review --findings`, and plays `entire review` like Entire CLI 0.13:
  a header, silence while reviewers run, every reviewer section, the counts line, "Generating
  final report", the verdict, "Review complete." and a findings handle. It writes the review
  manifest in the repository's git folder.
- `agents/claude` and `agents/codex` (`fake/agent.cjs`): short-lived reviewer and judge
  processes with real-looking command lines. A reviewer writes Entire's session state and a
  Claude Code transcript or Codex rollout with a few tool calls, in the fake agent homes.
- `bin/review-gate` (`fake/review-gate.cjs`): the custom command. `run` wraps the fake
  `entire review` with a round marker; `status` prints the gate's state as JSON, after waiting
  the milliseconds in `<test home>/fake/status-delay` if that file exists (at most 50 s).

The review's mode comes from `<test home>/fake/mode` (the driver sets it per state), or
`FAKE_REVIEW_MODE`: `success`, `fail` (the Codex reviewer fails), `unrecorded` (it is missing
from Entire's manifest), `slow` (about a minute of reviewing, half a minute of judging), `hang`
(reviewers never finish, to test Stop) or `crash` (the review fails before Entire has a result). Every fake exits within 15 minutes.

## A real review

To check the UI with real Entire output once, restart the daemon in real-agents mode and pass a
checkout that has Entire set up. This is the one mode that uses your own setup on purpose, and
only where a real review needs it:

```bash
scripts/ui-test/stop.sh && scripts/ui-test/start.sh --real-agents
scripts/ui-test/screenshot.sh --views desktop-light,phone-light \
  --real-repo /path/to/checkout --profile <entire profile>
```

This adds the checkout as a project in the test daemon, sets it up in profile mode and starts
one review from the panel, screenshotting it until it ends (`real-*.png`). What real-agents mode
shares with your setup, exactly:

- The daemon keeps the isolated `HOME` (`<test home>/home`) and git without user or system
  config, as in the default mode; Paseo's own start-up work never sees your home folder.
- Its `PATH` starts with `<test home>/real/bin`, then the harness's tools, then your `PATH`, so
  Entire finds the `claude` and `codex` programs.
- `<test home>/real/bin/entire`, written by `start.sh`, runs your Entire CLI with your `HOME`
  and without the harness's git and agent-home overrides. Only processes started through it get
  your setup: the review (`entire review`, its reviewers and its judge) and the plugin's Entire
  checks (`entire version`, `entire status`, `entire review --list`, `entire session list`). The
  reviewers use your Claude Code and Codex accounts and write their usual session files under
  `~/.claude` and `~/.codex`; Entire writes its hooks and metadata in the checkout.
- The daemon's `CLAUDE_CONFIG_DIR` and `CODEX_HOME` point to `~/.claude` and `~/.codex`, for the
  plugin to read the reviewers' session files (live activity) and Codex's trust settings. It
  never writes there.

Restart with `start.sh` (no flag) before the scripted states again.

## What it creates

- The test home (`$HOME/.paseo-test`): the marker `.paseo-entire-ui-test`, `config.json`,
  `paseo.pid`, `daemon.log`, `terminal-worker.log`, the daemon's identity and data (`server-id`,
  `daemon-keypair.json`, `local-credential`, `cli-client-id`, `agents/`, `projects/`,
  `creations/`, `schedules/`, `runtime/`, `terminal-worker/`, `models/`, `plugin-settings/`), the
  isolated `home/`, `tmp/`, `run/` (process records), `harness-agents`, `fake/` (with `lib/`),
  `real/bin/entire` (real-agents mode only), `fixtures/acme-api/` and `screens/`.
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

This refuses while a screenshot capture runs or the test daemon's state cannot be verified.
Otherwise it stops the test daemon and the fake processes, waits for them, checks that none of
them still runs, and deletes the test home (only a folder with the harness's marker). It marks
the marker "removal in progress" first, so no other script uses the home from then on, and
removes the start lock and the marker last. If the deletion stops part way (a file it cannot
delete, say), fix that and run `remove.sh --yes` again: it finishes the removal. By hand:

1. `scripts/ui-test/stop.sh` (or `paseo daemon stop --home "<test home>"`), then check with
   `scripts/ui-test/status.sh` that nothing is left. Its first line names the test home in use
   (`$PASEO_TEST_HOME`, else `$HOME/.paseo-test`).
2. Check that this folder holds the marker `.paseo-entire-ui-test`, then delete that folder, and
   only that one: `rm -rf "<test home>"`.
3. Optionally `npm uninstall playwright` here, and if you downloaded a browser only for this,
   delete its folder from the Playwright cache (for example
   `~/Library/Caches/ms-playwright/chromium_headless_shell-1248`). The harness itself never
   downloads one.

The regular daemon, `~/.paseo` and its plugins are never touched.
