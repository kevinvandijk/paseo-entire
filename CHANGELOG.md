# Changelog

## 0.1.0

First release.

- Start an Entire review from an agent (`/entire-review`, the Command Center) or from the
  workspace's Entire Reviews panel, with an Entire profile or a custom command such as a review
  gate.
- Follow each reviewer live in the panel and in the starting agent's chat, then read the verdict,
  the findings per reviewer and Entire's output.
- Send the findings to an agent, stop a review, and see reviews started outside Paseo.
- Checks before a review: Entire and its version, `entire status`, the profile, the configured
  commands, Entire's Codex hooks (in worktrees too) and Codex hook trust.
- Problems after a review: reviewers that failed or that Entire did not record, and files that
  changed in the checkout during the review.
- Per-repository settings shared by all worktrees, with an optional gate status command and a
  round marker file.
