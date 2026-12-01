# Entire Reviews for Paseo

A [Paseo](https://paseo.sh) plugin that starts [Entire](https://docs.entire.com) code reviews from
Paseo, follows the reviewers live, and brings the verdict and findings back into Paseo: start a
review with `/entire-review` or the Command Center, watch it in a workspace panel and in the
agent's chat, send the findings to an agent, and see reviews started outside Paseo.

![A finished Entire review in the panel and in the agent's chat](assets/screenshot-review-done.png)

[OVERVIEW.md](OVERVIEW.md) is the user-facing description shown in Paseo: setup, what the plugin
runs and reads, where data goes, and the side effects that come from Entire.

This project is not affiliated with or endorsed by Entire.

## Requirements

- Paseo 0.15.0 or later on macOS or Linux, with plugins enabled on the daemon.
- The Entire CLI on the daemon machine (tested with 0.13).
- Node.js and npm for development.

## Package

The npm package will be `@kevinvandijk/paseo-entire`. It is not published yet; install it from a
working copy as below.

## Development

```bash
npm install
npm run typecheck      # server and client tsconfigs
npm test               # vitest
npm run test:watch
npm run check:client   # app-side code uses React Native primitives only
```

Install the working copy on your local daemon as a separate dev build, then reload it after
changes and read its logs:

```bash
paseo plugin install "$PWD" --id paseo-entire-dev
paseo plugin reload paseo-entire-dev
paseo plugin logs paseo-entire-dev
```

In Paseo worktrees the same commands are scripts in `paseo.json` (`dev-install`, `dev-reload`,
`dev-logs`, `typecheck`, `test`, `check-client`).

To test the UI without touching your own Paseo setup, `scripts/ui-test/` runs an isolated test
daemon with scripted reviews and screenshots every state headlessly; see
[docs/ui-testing.md](docs/ui-testing.md).

## Layout

- `index.client.tsx`, `client/`: app side. The workspace panel (`client/panel/`), the settings
  screen, the agent timeline row, `/entire-review`, Command Center items and "Send findings to
  agent".
- `index.server.ts`, `server/`: daemon side. `server/engine/` checks the setup, starts, follows
  and stops runs, and reads Entire's output and files; `server/activity/` reads the reviewers'
  session files for live activity; `server/handlers.ts` holds the RPC handlers.
- `shared/`: the settings schema, RPC contracts, run-state model and timeline row, used by both.
- `test/`: vitest suites with synthetic fixtures.
- `docs/plan.md`: the plan and the findings it is based on.

Review commands are stored as argument lists and started without a shell. The settings screen
splits a one-line command like a POSIX shell would, but rejects anything a shell would expand or
interpret (pipes, redirects, variables, globs, `~`).

## Known limits

- Live activity reads the internal session formats of Claude Code and Codex, which can change.
- Reviews started outside Paseo cannot be stopped from Paseo.
- A process id could be reused between the stop check and the signal (milliseconds).
- If the review's root process exits while Stop lists its processes, Stop cannot see every
  reviewer and reports that processes may still be running.
- A review process that survives Stop blocks new reviews in that checkout until it ends.
- The checkout comparison is limited in time and size, and Stop ends it; the result then says
  changes may be missing.
- Command cleanup leaves a detached child running when it cannot check it within its 1 s budget.
- Entire keeps the session state of reviewers ended by Stop marked as active.

## License

MIT
