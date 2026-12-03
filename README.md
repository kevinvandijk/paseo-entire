# Entire Reviews for Paseo

A [Paseo](https://paseo.sh) plugin that starts [Entire](https://docs.entire.com) code reviews from
Paseo, follows the reviewers live, and brings the verdict and findings back into Paseo: start a
review with `/entire-review` or the Command Center, watch it in a workspace panel and in the
agent's chat, send the findings to an agent, and see reviews started outside Paseo.

![A finished Entire review in the panel and in the agent's chat](assets/screenshot-review-done.png)

[OVERVIEW.md](OVERVIEW.md) is the description shown in Paseo: setup, what the plugin runs and
reads, where data goes, the side effects that come from Entire, and known limits.

This project is not affiliated with or endorsed by Entire.

## Install

Once it is listed in the [Paseo plugin directory](https://paseo.sh/plugins), use the install
command on its listing page. Until then, install it straight from npm:

```bash
paseo plugin add npm:@kevinvandijk/paseo-entire
```

In the app, paste the source in Settings, Plugins. Then add your repository in the plugin's
settings, as described under Setup in [OVERVIEW.md](OVERVIEW.md).

## Requirements

- Paseo 0.15.0 or later, on macOS or Linux.
- The [Entire CLI](https://docs.entire.com) 0.13 on the machine that runs the Paseo daemon, set
  up in the repository you review, with the reviewer agents your Entire profile uses (such as
  Claude Code and Codex).

## Development

```bash
npm install
npm run typecheck      # server and client tsconfigs
npm test               # vitest
npm run check:client   # app-side code uses React Native primitives only
```

Install the working copy on your local daemon as a separate dev build, then reload it after
changes and read its logs:

```bash
paseo plugin install "$PWD" --id paseo-entire-dev
paseo plugin reload paseo-entire-dev
paseo plugin logs paseo-entire-dev
```

To test the UI without touching your own Paseo setup, `scripts/ui-test/` runs an isolated test
daemon with scripted reviews and screenshots every state; see
[docs/ui-testing.md](docs/ui-testing.md). [CHANGELOG.md](CHANGELOG.md) lists the releases.

## License

MIT
