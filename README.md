# Entire Reviews for Paseo

A [Paseo](https://paseo.sh) plugin for starting [Entire](https://docs.entire.com) code reviews
from Paseo and following them live.

This project is not affiliated with or endorsed by Entire.

## Status

Early development. This version stores per-repository review settings (an Entire review profile
or a custom review command, an optional status command, an optional "round running" marker file
and extra `PATH` entries) and has the daemon-side run engine: checks before a review, starting,
following and stopping reviews, reading Entire's output and manifests, and detecting reviews
started outside Paseo. The workspace panel that uses it comes next. See [docs/plan.md](docs/plan.md)
for the plan.

## Requirements

- Paseo 0.15.0 or later, with plugins enabled on the daemon.
- The Entire CLI on the daemon machine.

## Development

```bash
npm install
npm run typecheck
npm test
npm run check:client   # React Native primitives only in client code
```

Install the working copy on your local daemon as a separate dev build, then reload it after
changes:

```bash
paseo plugin install "$PWD" --id paseo-entire-dev
paseo plugin reload paseo-entire-dev
paseo plugin logs paseo-entire-dev
```

The same commands are available as scripts in Paseo worktrees through `paseo.json`.

Layout: `index.client.tsx` and `client/` run in the Paseo app, `index.server.ts` and `server/` run
in a daemon subprocess, and `shared/` holds the settings schema, the RPC contracts and the
run-state model used by both.

Review commands are stored as argument lists and started without a shell. The settings screen
accepts a command on one line and splits it like a POSIX shell would, but rejects anything a shell
would expand or interpret (pipes, redirects, variables, globs, `~`).

## License

MIT
