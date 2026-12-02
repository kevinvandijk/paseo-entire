/** Synthetic Entire CLI output and files, shaped like Entire CLI 0.13. All ids and paths are fake. */

export const CHECKOUT = "/tmp/example-repo";
export const COMMON_DIR = "/tmp/example-repo/.git";

export const REVIEW_STDOUT = [
  "Reviewing feature/parser vs 0123456789abcdef0123456789abcdef01234567: 1 commit, 2 files changed, 0 uncommitted",
  "# claude-code:model-a  (claude-code, model model-a) review",
  "",
  "**Verdict:** approve with nits. The parser change is fine.",
  "",
  "- [low] src/parser.ts:12: the error message could name the field",
  "# codex:model-b-1  (codex, model model-b.1) review",
  "",
  "I'll check the parser against the stated intent.",
  "approve — No issues found.",
  "2 agent(s) done — 2 succeeded, 0 failed, 0 cancelled",
  "Generating final report with Claude Code · model-c...",
  "approve — Both reviewers approve; one low finding about an error message.",
  "Review complete.",
  "",
  "Browse findings:",
  "  entire review --findings '20260102T030405'",
];

export const REVIEW_STDERR = [
  "Note: review_profiles.quick.task is configured but not applied: it did not come from .entire/settings.local.json or clone-local preferences.",
];

export function manifestJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    version: 1,
    worktree_path: CHECKOUT,
    created_at: "2026-01-02T04:04:05.123456+01:00",
    starting_sha: "0123456789abcdef0123456789abcdef01234567",
    sources: [
      {
        session_id: "00000000-0000-4000-8000-0000000000a1",
        agent: "claude-code",
        label: "claude-code:model-a  (claude-code, model model-a)",
        status: "succeeded",
        output: "**Verdict:** approve with nits.",
      },
    ],
    aggregate_output: "approve — Both reviewers approve.",
    ...overrides,
  });
}

export const MANIFEST_NAME = "20260102T030405-00000000-0000-4000-8000-0000000000a1.json";

export function sessionStateJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: "00000000-0000-4000-8000-0000000000b1",
    cli_version: "0.13.2",
    worktree_path: CHECKOUT,
    kind: "agent_review",
    phase: "active",
    agent_type: "Claude Code",
    started_at: "2026-01-02T04:04:06.000000+01:00",
    transcript_path: "/tmp/example-home/.claude/projects/-tmp-example-repo/00000000-0000-4000-8000-0000000000b1.jsonl",
    owner: { pid: 4103, start: "1767322446.1", host: "example-host", name: "2.0.0" },
    ...overrides,
  });
}

export const STATUS_JSON_CLEAN = JSON.stringify({
  enabled: true,
  agents: ["Claude Code", "Codex"],
  active_sessions: [],
  hooks_outdated: [],
  codex_hooks: { state: "ok" },
});

export const STATUS_JSON_WARNINGS = JSON.stringify({
  enabled: true,
  agents: ["Claude Code", "Codex"],
  hooks_outdated: ["claude-code"],
  codex_hooks: { state: "out_of_date", worktree_path: CHECKOUT },
});

export const STATUS_PLAIN_WARNINGS = [
  "● Enabled · branch feature/parser",
  "  Agents · Claude Code, Codex",
  "  ! Claude Code hooks out of date · run 'entire doctor'",
  "  Checkpoints sync to: origin",
].join("\n");

export const PROFILE_LIST = [
  "Profiles:",
  "  quick",
  "    reviewers: claude-code · model-a, codex · model-b.1",
  "    judge:      Claude Code · model-c",
  "    output:     local",
  "  solo",
  "    reviewers: claude-code · model-a",
  "    judge:      Claude Code · model-c",
  "",
  "Run one with `entire review <name>`.",
].join("\n");

export const HOOKS_JSON = JSON.stringify({
  hooks: {
    SessionStart: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex session-start" }] }],
    PostToolUse: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex post-tool-use" }] }],
    Stop: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex stop" }] }],
  },
});

export function codexConfig(root: string, events: string[], projectTrusted = true): string {
  const lines = ['model = "model-b.1"', "", "[tui]", "theme = 'dark'", ""];
  if (projectTrusted) lines.push(`[projects."${root}"]`, 'trust_level = "trusted"', "");
  lines.push("[hooks.state]", "");
  for (const event of events) {
    lines.push(`[hooks.state."${root}/.codex/hooks.json:${event}:0:0"]`, 'trusted_hash = "sha256:0000"', "");
  }
  return lines.join("\n");
}

/** A linked worktree of CHECKOUT. In a worktree, Codex runs the main checkout's hooks file. */
export const WORKTREE = "/tmp/example-repo-feature";

/** `entire status --json` (Entire CLI 0.13.5) with a `codex_hooks` object. */
export function statusJsonWithCodexHooks(codexHooks: Record<string, unknown>): string {
  return JSON.stringify({
    enabled: true,
    agents: ["Claude Code", "Codex"],
    active_sessions: [],
    agent_help: "entire agent-help",
    codex_hooks: codexHooks,
  });
}

/** Entire 0.13.5 in a worktree whose hooks file is not the one Codex runs. */
export const CODEX_HOOKS_WORKTREE = {
  state: "worktree_path_not_discovered",
  worktree_path: `${WORKTREE}/.codex/hooks.json`,
  discovered_path: `${CHECKOUT}/.codex/hooks.json`,
  project_layer_path: `${WORKTREE}/.codex`,
};

/** HOOKS_JSON with a different Stop hook. */
export const HOOKS_JSON_CHANGED = JSON.stringify({
  hooks: {
    SessionStart: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex session-start" }] }],
    PostToolUse: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex post-tool-use" }] }],
    Stop: [{ matcher: null, hooks: [{ type: "command", command: "entire hooks codex stop", timeout: 30 }] }],
  },
});
