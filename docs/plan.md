# paseo-entire: plan

Status: decisions settled, nothing built yet. Next step: a trial run with the Entire CLI.

## What it is

Entire Reviews: a Paseo plugin that integrates Paseo with [Entire](https://docs.entire.com).
Start Entire code reviews from Paseo, follow them live, bring the results and reviewer sessions
into Paseo, and show Entire's trail findings and scores for a workspace's PR. Published publicly
on npm and listed in the Paseo plugin directory. Not affiliated with Entire.

## Why

Some repos run a review gate around `entire review`: a script that starts several reviewer agents
through an Entire review profile, verifies their runs through Entire's manifests and
`entire session info`, tracks findings over a few rounds, and writes a receipt that other tooling
checks. The goal is to use such gates from Paseo without changing the repo that owns them, and to
offer the same for any repo that uses Entire.

Approaches weighed:

- Change a gate so its reviewers run as Paseo agents: needs changes to the repo, its policy and
  its team's workflow. Set aside.
- A plugin around Entire, with no changes to any repo (chosen). Entire keeps starting the
  reviewers itself, so its evidence stays real.
- Ruled out: a stand-in `entire` binary that makes Paseo agents the reviewers. It would mean
  producing Entire's manifests and session data ourselves, forging the evidence a gate verifies.

## Design

### Generic core (any repo that uses Entire)

1. **Start a review from Paseo:** an `/entire-review` slash command and a Command Center item.
   The daemon side runs the review command in the workspace's directory, with a PATH that includes
   the tools it needs (the Paseo daemon's PATH may lack tools such as `bun` that a gate needs).
2. **Live progress** in a workspace panel and as a timeline row in the agent that started the
   review, updated in place.
3. **Results into Paseo:** verdict, findings and status in the panel and the timeline row, with a
   "Send findings to agent" action (for example to the implementer that owns the code).
4. **Reviewer sessions in Paseo:** after each reviewer finishes, import its session with
   `paseo import <session-id> --provider claude|codex`. Not while it runs: importing a session
   another process is still writing to is risky.
5. **PR status:** Entire's trail findings and Confidence, Risk, Drift and Security scores for the
   workspace's PR.

### Configurable review command per repo

- Default: `entire review --profile <profile>`.
- Repos that wrap their own gate around Entire set a custom command in the plugin's settings on
  the user's machine, for example a gate script with its own steps (preflight, run, finalize,
  check) and working files (state, per-round output, a receipt). The plugin runs it and still
  monitors the Entire reviewers underneath. No repo changes needed.
- A command only runs when the user configured it explicitly (plugins are trusted code; keep it
  safe for others).

### Monitoring processes that run outside Paseo

The plugin's daemon side is a normal process, so it can observe what those processes leave behind.
From most to least reliable:

1. **The review command (reliable):** output, start, end, exit code, and any working files the
   user points the plugin at.
2. **Reviewer processes (reliable):** `entire review` starts the `claude` and `codex` CLIs as child
   processes; the process list shows which runs, for how long, and when it stops or crashes. A stop
   button can end the run.
3. **What reviewers are doing (works, may break on updates):** Claude Code writes
   `~/.claude/projects/…/<session>.jsonl`, Codex writes `~/.codex/sessions/…/rollout-*.jsonl`,
   both live. Following them shows files read, tool calls and interim text. Internal formats, not
   public interfaces: feature-detect and drop this layer quietly if a format changes. Match
   sessions to the run by directory, start time and `entire session list --json`.
4. **Entire's own progress (unknown until tried):** what `entire review` prints while running is
   not documented.

Not possible: messaging or steering a reviewer mid-run (only stopping it); Paseo permission prompts
or agent status for the reviewers.

### Relevant platform facts (checked 2026-11-12, Paseo 0.15.0, Entire CLI 0.13.2)

- Plugin hooks (`server.addHook`, Paseo 0.14+): `agent.create.before`, `agent.open.before` (launch
  `env`, `tools`, `mcpServers`), `agent.turn.after` (final text via
  `paseo.agents.ref(id).timeline.refetch`), permission hooks, workspace hooks. Hooks time out after
  30 s; tools after 10 min.
- Plugin RPCs are callable from client surfaces only; the `paseo` CLI has no plugin RPC command.
- The plugin SDK can create agents (`provider/model`, mode, thinking), `run`/`send`/`waitForFinish`,
  read `runtimeInfo` and timelines, and append plugin timeline rows (64 KiB cap, in memory).
- Plugin settings: `defineSettings` documents with `scope: "host"` (shared by the host's clients)
  and `client.addSettingsScreen` with Paseo's settings components. Fits per-repo review commands.
- Entire: reviewers are started by Entire itself (`--set-agents`, profiles in
  `.entire/settings.json` or `.entire/settings.local.json` `review_profiles`, judge agent
  consolidates a verdict, output `local` or `trail`); custom agents only via
  `entire-agent-<name>` executables; `entire session attach --review` tags a session; no
  documented way to record a verdict produced elsewhere. `entire review --findings` browses local
  findings. Entire has an API and a Go SDK (trail reviews, findings).

## Project setup

1. `paseo plugin init` in this repo for the standard layout (`client/`, `server/`, `shared/`,
   `paseo-plugin.json` with `requirements.paseo`, e.g. `>=0.15.0`).
2. A `paseo.json` for worktree setup (`npm install`) and scripts: typecheck, tests, install and
   reload the dev build on the local daemon (`paseo plugin install <path> --id paseo-entire-dev`,
   `paseo plugin reload`, `paseo plugin logs`).
3. `README.md` (GitHub audience), `OVERVIEW.md` (directory page: what it does, how, setup,
   capabilities, permissions and where data goes, e.g. Entire and agent providers; no install
   commands, badges, changelog or marketing), `LICENSE` (MIT), a screenshot in `assets/`, committed
   `package-lock.json`, `npm-shrinkwrap.json` once there are runtime dependencies. Paseo supplies
   its SDK, React, React Native, TanStack Query and Zod: keep those in `devDependencies`.
4. CI (GitHub Actions): typecheck, unit tests with synthetic fixtures (process lists, session
   files, Entire output), `npm pack --dry-run --ignore-scripts` to check package contents.
5. UI rules: React Native primitives only, colors from `theme.colors`, compact layout for mobile.

## Names

- npm package: `@kevinvandijk/paseo-entire` (scoped; `--access public` on first publish).
- Plugin ID: `paseo-entire`; local dev build installs as `paseo-entire-dev`.
- Display name (manifest `name`): "Entire Reviews". Can change in any release; the package name,
  plugin ID and directory slug are effectively fixed once published.
- Licence: MIT.

## Publishing and the directory

- Public npm package: the directory then opens update PRs for new versions automatically
  (GitHub-only sources need manual update submissions).
- Listing: issue form in `getpaseo/plugins` (submit-plugin template) with the npm package as
  source, categories and screenshot URLs. A bot opens a review PR; a reviewer inspects code and
  dependencies without running it and pins the approved version. Read `getpaseo/plugins`
  `REVIEW.md` before submitting (locked dependencies, clear data access, explicit user
  confirmation before any runtime download).
- The directory only accepts public GitHub repos and public npm packages. This repo stays private
  through the first build and goes public just before the first npm publish.

## Maintenance

Semver in `package.json`, changelog in the repo, up-to-date `requirements.paseo`; watch Entire CLI
releases and the Claude Code and Codex session formats.

## First version (v0.1, own use)

- Start a review with `/entire-review` and a Command Center item; per repo either
  `entire review --profile <profile>` or a custom command set in the plugin settings, run with a
  PATH that has the tools it needs.
- Live progress in a workspace panel and an updating timeline row in the agent that started it.
- Results: verdict, findings, status, and "Send findings to agent".
- Monitoring layers 1 (command output and working files) and 2 (reviewer processes, with a stop
  button).
- Decided after the trial: monitoring layers 3 and 4, and whether a gate's multi-step flow
  (preflight, run, finalize, check) is supported in v0.1 or one configured command is enough.

Later (v0.2): importing finished reviewer sessions into Paseo; PR status (trail findings and
scores, needs Entire's API and auth). Then publish on npm and submit to the directory.

## Delivery plan

1. **Trial run first:** run one Entire review round by hand on a small change and check what
   `entire review` prints, where reviewer session files land, and whether they link to the run
   reliably. That decides monitoring layers 3 and 4.
2. Refine this plan with the findings.
3. Build: designer agent for the panel (real UI), implementer, independent reviewer; PRs in this
   repo, opened as drafts.
4. First version for own use, then publish on npm and submit to the directory.
