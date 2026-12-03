Entire Reviews starts [Entire](https://docs.entire.com) code reviews from Paseo and shows them
while they run. In an Entire review, several AI reviewers, such as Claude Code and Codex, review a
workspace's changes in parallel, then a judge combines their reviews into a verdict and findings.
This plugin starts that review in a Paseo workspace, follows each reviewer live and brings the
result back into Paseo. It is not affiliated with Entire.

## What it does

- Start a review from an agent with the `/entire-review` slash command, or with "Start Entire
  review" in the Command Center. The workspace's Entire Reviews panel has a Start review button
  too. With an Entire profile you can add an extra prompt for the reviewers.
- Follow the review in the Entire Reviews panel, and in a row in the chat of the agent that started
  it: each reviewer's model, what it is doing now, its turns and status, then the judge.
- Read the result: the verdict, findings per reviewer, Entire's output, and problems the plugin
  noticed, such as a reviewer that failed, a reviewer Entire did not record, or files that changed
  in the checkout during the review.
- Send the findings to an agent in the workspace, with an optional note, or copy them.
- Stop a review the plugin started.
- See reviews started outside Paseo, for example by an agent that runs a review gate itself.
- With a custom gate command, show the gate's status from an optional status command.

The plugin starts the configured review command in the workspace's checkout on the Paseo host,
watches its processes, reads the reviewers' session files for live activity and reads Entire's own
files for the result.

## Setup

1. Install the [Entire CLI](https://docs.entire.com) on the machine that runs the Paseo daemon and
   set up Entire in the repository.
2. Add the repository in the plugin settings: Settings, Plugins, Entire Reviews, or "Entire Reviews
   settings" in the Command Center, or "Set up this repository" in the panel. Enter the
   repository's main checkout; its worktrees share the settings. Then choose what a review runs:
   - **Entire profile:** runs `entire review --profile <profile>`. The plugin lists the profiles
     found in the repository's `.entire/settings.json` and `.entire/settings.local.json`.
   - **Custom command:** runs your own command, such as a review gate (`scripts/review-gate run`)
     that wraps `entire review`. Commands are started directly, without a shell.
   - **Status command (optional):** a command that prints the gate's state as JSON. It runs after
     each review and when you open or refresh the panel.
   - **Round running marker (optional):** a file, relative to the checkout's git directory, that
     exists while a review round runs, so the panel can show rounds started outside Paseo.
   - **Extra PATH entries:** absolute directories searched before the daemon's `PATH`, for tools
     the daemon does not find.
3. For Codex reviewers, Codex must trust the repository's Entire hooks. Without that trust, Codex
   reviewers still run but Entire does not record them. The plugin checks this before a review and
   never grants trust itself: its checks in the panel show the command to run, such as
   `cd /Users/you/dev/acme/api && codex`, and you accept the prompts. Run it in the folder the
   check names: a Codex entry for a worktree's own folder takes precedence over the main
   checkout's. In a worktree, Codex runs the main checkout's `.codex/hooks.json` (a bare
   repository's worktrees use their own), so that is the file the check reads; the panel warns
   when the worktree's own copy differs from it. Codex
   trusts hooks by their content, so trust needs renewing when Entire's hooks change. Neither the
   plugin nor Entire can check the saved trust against the current hooks, so the plugin reports
   only missing trust, and the problems `entire status` reports.

Requires Paseo 0.15.0 or later on macOS or Linux. Tested with Entire CLI 0.13, Claude Code and
Codex.

## What it runs and reads

- **Runs:** only the commands you configured, in the workspace's checkout. Besides those it runs
  `entire version`, `entire status`, `entire status --json` and `entire review --list` to check
  the setup, `entire session list --json` to link reviewers to their sessions, read-only `git`
  commands (`rev-parse`, `status`, `diff --cached`, `config --get remote.origin.url`, and
  `config --file` for `core.worktree` and `core.bare` to find the main checkout), and `ps` (plus
  `lsof` on macOS) to find the review's processes and reviews started outside Paseo.
- **Reads:** Entire's files in the git directory (`entire-sessions/`, `entire-review/manifests/`)
  and in the checkout (`.entire/logs/entire.log`, `.entire/settings*.json`), the checkout's
  `.codex/hooks.json` (in a worktree also the main checkout's) and Codex's `config.toml` for hook
  trust, the checkout's changed files before
  and after a review (to notice changes made during it), and the reviewers' session files: Claude
  Code's under `~/.claude` (or `$CLAUDE_CONFIG_DIR`) and Codex's under `~/.codex` (or
  `$CODEX_HOME`).
- **Stores:** the repository settings on the Paseo host. The review command's output goes to a
  temporary `paseo-entire-run-*` folder, removed when the run ends; folders left behind are removed
  when the plugin starts, once unchanged for a day. The panel's run history is kept in memory, up
  to 20 runs per workspace, and is gone when the plugin reloads or restarts. A review started from
  an agent also gets a summary row in that agent's timeline in Paseo, which Paseo 0.15 keeps in
  the daemon's memory. That row can outlast the plugin's history; sending its findings then says
  "The full output of this run is no longer available."
- **Sends:** the plugin itself sends nothing over the network. Entire and its reviewer agents send
  your code, prompts and tool results to their own services, under their own accounts and
  settings. Findings you send to an agent become part of that agent's conversation, so they go to
  its provider.

## Side effects of Entire

These come from Entire, not from the plugin:

- A review installs Entire's git hooks in the checkout, including a `pre-push` hook that pushes
  Entire's session data with your next push.
- Entire copies reviewer transcripts into `.entire/metadata/` in the checkout.
- Once you trust a project in Codex, Codex reviewers run with a workspace-write sandbox instead of
  read-only, so they can change files in the workspace. The plugin reports it when the checkout
  changed during a review. Network access for the commands they run follows your Codex sandbox
  settings and is off by default. Those come from your Codex config in `$CODEX_HOME` (default
  `~/.codex`) and from a trusted repository's `.codex/config.toml`, which takes precedence. That
  setting does not limit MCP servers (from those configs or the Entire review profile, run as
  configured), Codex web search or app connectors. The plugin changes none of this.

## Known limits

- Live activity reads the internal session formats of Claude Code and Codex. If a format changes,
  a reviewer shows "live activity unavailable"; the review itself still runs and finishes.
- Reviews started outside Paseo are shown but cannot be stopped from Paseo.
- A process id could be reused in the few milliseconds between the plugin's check and its stop
  signal.
- If the review's root process exits while Stop is listing its processes, the plugin cannot see
  every reviewer, and reports that the review's processes may still be running.
- If a review's process survives Stop, the plugin reports it, and a new review in that checkout
  cannot start until that process ends.
- The checkout comparison after a review is limited in time and size. Stopping a review while it
  finishes ends the comparison too. In both cases the result says that changes made during the
  review may not be listed.
- When the plugin cleans up a command it ran, such as the status command, a detached child it
  cannot check within the 1 second cleanup budget is left running.
- Entire keeps the session state of reviewers ended by Stop marked as active.
