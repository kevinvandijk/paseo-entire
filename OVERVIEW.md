Entire Reviews connects Paseo to [Entire](https://docs.entire.com) code reviews. The goal is to
start an Entire review for a workspace from Paseo, follow its reviewers live, and bring the
verdict and findings back into Paseo. It is not affiliated with Entire.

This is an early development version. It only stores review settings per repository; it does not
start or monitor reviews yet.

## Settings

Open the plugin's settings under Settings, Plugins, or run "Configure Entire Reviews" from the
Command Center. Settings are stored on the Paseo host and apply to every worktree of a repository.
For each repository you can set:

- An Entire review profile, or a custom command that wraps `entire review` (for example a review
  gate script). Commands run without a shell, in the workspace directory.
- An optional status command that prints the gate's status as JSON.
- An optional marker file, relative to the git directory, that exists while a review round runs.
- Extra directories to put in front of `PATH`, for tools the Paseo daemon's `PATH` does not have.

When you add a repository, the plugin runs `git rev-parse` in the path you enter to find the
repository's main checkout. Nothing is sent outside the Paseo host.

## Requirements

Paseo 0.15.0 or later on macOS or Linux, and the Entire CLI on the daemon machine.
