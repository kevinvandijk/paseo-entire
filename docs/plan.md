# paseo-entire: plan

Status: decisions settled, first trial run done (findings below), nothing built yet.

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
  the user's machine, for example a gate script with its own steps (preflight, freeze, test, run,
  finalize, check) and working files (state, per-round output, a receipt). The plugin runs it and
  still monitors the Entire reviewers underneath. No repo changes needed.
- Steps that need an agent's judgement (choosing the intent, paths and checks for a review scope)
  stay with the agent. The plugin runs and watches review rounds and shows the gate's state; for a
  gate it can take an optional status command (JSON output) and an optional "round running" marker
  file, both configured per repo.
- A command only runs when the user configured it explicitly (plugins are trusted code; keep it
  safe for others).
- Reviews started outside the plugin (for example by an agent running a gate itself) should still
  show up: detect them through the process list and Entire's session state for the workspace.

### Monitoring processes that run outside Paseo

The plugin's daemon side is a normal process, so it can observe what those processes leave behind.
Updated with the trial run (Entire CLI 0.13.2, Claude Code, codex-cli 0.162.1):

1. **The review command (reliable):** start, end, exit code and output. `entire review` exits 0
   even when a reviewer failed, so its exit code is not a result. A gate's own files are the
   authoritative result when there is a gate (state file, status command, a marker file that exists
   only while a round runs).
2. **Reviewer processes (reliable for liveness):** when the plugin starts the command it is the
   parent of `entire review`, which starts the reviewers in parallel (`claude -p … --model <m>`,
   `codex exec … --model <m>`, both with `ENTIRE_REVIEW_SESSION=1` and `ENTIRE_REVIEW_AGENT`), then
   the judge (`claude --print … --model <judge>`) only after all reviewers finish. The judge
   appearing means "all reviewers done, judging". Reviewer exit codes are not visible from outside;
   Entire reports them as statuses. A stop button can end the run.
3. **What reviewers are doing (the only live view):** Claude Code writes
   `~/.claude/projects/<cwd-encoded>/<session-id>.jsonl` and Codex writes
   `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`, both live and per turn (tool calls, model,
   token counts, completion). A Claude reviewer links to the run exactly: its session id is in
   Entire's session state (`<git-common-dir>/entire-sessions/<id>.json` with `transcript_path`,
   `owner.pid`, `kind: agent_review`) and in `entire session list --json`. A Codex reviewer links
   just as exactly when Codex runs the repo's Entire hooks (its session state also records the
   model); without that, match it by `cwd`, git commit, `originator: codex_exec` and a start time
   within about a second of the launch.
   Internal formats: feature-detect and drop this layer quietly if a format changes.
4. **Entire's own output (final summary only):** non-TTY stdout is plain text with no JSON mode:
   a header line, then nothing until every reviewer is done, then all reviewer sections at once,
   "N agent(s) done — S succeeded, F failed, C cancelled", the judge's verdict and a findings
   handle (`entire review --findings '<handle>'`). Live lifecycle events for hook-tracked
   reviewers are in `.entire/logs/entire.log` (JSON lines). The per-run manifest
   (`<git-common-dir>/entire-review/manifests/<run>-<session>.json`, `version: 1`) is written at
   the end and lists only hook-tracked reviewers.

Not possible: messaging or steering a reviewer mid-run (only stopping it); Paseo permission prompts
or agent status for the reviewers.

### Trial findings that shape the plugin

- **Clean environment:** when a review is started from an agent, that agent's `CLAUDECODE` and
  `CLAUDE_CODE_*` variables leak into every reviewer and the judge. Launch `entire review` with
  them removed.
- **Checks before and after a run:** before, `entire` on PATH and its version, `entire status`
  warnings (hooks out of date), and for Codex reviewers whether the user's Codex config has hook
  trust for the repo. Codex only runs a project's hooks once their trust is saved, and skips
  untrusted hooks silently: the Codex reviewer then runs but Entire does not record it, while
  `entire review --agents` still says "hooks installed". Trust is saved once per repository (a
  trust saved from any checkout covers all its worktrees) and per hook content hash, so a changed
  hooks file needs trust again. The plugin never grants trust itself: before a run it tells the
  user to run `codex` once in the repo and accept the prompts; after a run it flags a reviewer
  that ran but is missing from Entire's manifest.
- **Codex sandbox:** once a project is trusted, Codex reviewers started by Entire run with a
  `workspace-write` sandbox instead of `read-only`. Network access for the commands they run
  follows the user's own Codex sandbox settings (Entire passes `CODEX_HOME` through and sets no
  sandbox flags): `$CODEX_HOME/config.toml` (default `~/.codex`) and a trusted repository's
  `.codex/config.toml`, which takes precedence (Codex skips it when a review profile carries agent
  config, because Entire then marks the checkout untrusted for that run). It is off by default.
  MCP servers from those configs or the review profile run as configured, outside that setting.
  The plugin changes neither. Mention it in OVERVIEW.md; a run should report it when the checkout
  changed during the review.
- **Side effects to explain in OVERVIEW.md:** a review installs Entire's git hooks into the checkout
  (including a `pre-push` that pushes session data with the user's next push) and copies reviewer
  transcripts into `.entire/metadata/`. That is Entire's behaviour, not the plugin's.
- **Profile settings:** Entire 0.13.2 applies a profile's `task` and per-reviewer `prompt` only
  from `.entire/settings.local.json` or clone-local preferences, and says so on stderr. Surface
  such stderr notes in the panel.
- **Login:** not needed for local reviews (`output: local`). Trail output and PR status need it.
- The judge leaves an empty-ish Claude project folder per run in `~/.claude/projects`; ignore those
  when matching sessions.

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
- Added after the trial (decided):
  - Layer 3 in v0.1, since it is the only live view: per reviewer, current activity (tool calls,
    turns, tokens), feature-detected.
  - Layer 4 only for the final summary, the findings handle and stderr notes, plus Entire's JSON
    log for hook-tracked reviewers.
  - Gates: one configured run command per repo, plus an optional status command and an optional
    "round running" marker file. Agent-driven steps (freeze and the like) stay with the agent.
  - Checks before a run (see trial findings) and a clean environment for the launch.
  - Show reviews started outside the plugin in the same workspace.

Later (v0.2): importing finished reviewer sessions into Paseo; PR status (trail findings and
scores, needs Entire's API and auth). Then publish on npm and submit to the directory.

## v0.1 build tickets

| # | Ticket | Who | PR |
|---|---|---|---|
| B1 | Scaffold and CI: plugin layout, manifest, package.json, LICENSE, `paseo.json` (setup, typecheck, tests, dev install and reload), Vitest, GitHub Actions (typecheck, tests, `npm pack --dry-run`) | implementer | A |
| B2 | Settings and shared contracts: host-scoped per-repo settings (repo path, default profile or custom run command, optional status command, marker file, extra PATH entries), RPC contracts and the run-state model | implementer | A |
| B3 | Run engine: start the command in the workspace with a clean environment and PATH, track the process tree, stop, capture output, parse Entire's final output and manifest, run a gate's status command, watch its marker file | implementer | B |
| B4 | Checks before and after a run (Entire found and its version, `entire status` warnings, Codex hook trust, reviewers missing from the manifest, checkout changed during the review) | implementer | B |
| B5 | Reviews started outside the plugin: detect them from the process list, Entire's session state and the gate marker | implementer | B |
| B6 | Live reviewer activity: link reviewer sessions to the run, follow Claude Code and Codex session files and Entire's JSON log, feature-detected | implementer | C |
| B7 | UI design spec: workspace panel, timeline row, `/entire-review`, Command Center item, settings screen, "Send findings to agent" | designer | (spec) |
| B8 | UI build from the spec | implementer | D |
| B9 | README, OVERVIEW.md (data flows, side effects, Codex trust and sandbox), screenshot, dev install and an end-to-end run on a real repo | implementer | E |

Every PR is a draft, gets an independent review (different model and provider from the
implementer), and the designer reviews the built UI against the spec. Test fixtures are synthetic.

## Delivery plan

1. **Trial run first (done):** two Entire review rounds by hand on a small change, observing
   output, processes, session files and Entire's local files. The second round, after saving Codex
   hook trust, recorded both reviewers and completed.
2. Refine this plan with the findings (done, see above).
3. Build: designer agent for the panel (real UI), implementer, independent reviewer; PRs in this
   repo, opened as drafts.
4. First version for own use, then publish on npm and submit to the directory.
