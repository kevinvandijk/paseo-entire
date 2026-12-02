import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../shared/run-state";
import { repoSettingsSchema } from "../../shared/settings";
import { type CheckTarget, codexTrustCommand, hasEntireCodexHooks, runPreRunChecks, shellQuote } from "../../server/engine/checks";
import type { CommandOptions, CommandResult } from "../../server/engine/command";
import {
  CHECKOUT,
  CODEX_HOOKS_WORKTREE,
  HOOKS_JSON,
  HOOKS_JSON_CHANGED,
  PROFILE_LIST,
  STATUS_JSON_CLEAN,
  STATUS_JSON_WARNINGS,
  STATUS_PLAIN_WARNINGS,
  WORKTREE,
  codexConfig,
  statusJsonWithCodexHooks,
} from "../fixtures/entire";

type Responses = Record<string, Partial<CommandResult>>;

function harness(options: {
  responses?: Responses;
  files?: Record<string, string>;
  executables?: string[];
  repo?: Record<string, unknown>;
  cwd?: string;
  repoKey?: string;
  commonDir?: string;
}) {
  const responses: Responses = {
    "entire version": { exitCode: 0, stdout: "Entire CLI 0.13.2\n" },
    "entire status --json": { exitCode: 0, stdout: STATUS_JSON_CLEAN },
    "entire status": { exitCode: 0, stdout: "● Enabled\n" },
    "entire review --list": { exitCode: 0, stdout: PROFILE_LIST },
    ...options.responses,
  };
  const executables = new Set(options.executables ?? ["entire"]);
  const calls: string[] = [];
  const target: CheckTarget = {
    cwd: options.cwd ?? CHECKOUT,
    repoKey: options.repoKey ?? CHECKOUT,
    ...(options.commonDir ? { commonDir: options.commonDir } : {}),
    repo: repoSettingsSchema.parse(options.repo ?? { profile: "solo" }),
    env: { PATH: "/opt/tools/bin:/usr/bin" },
    homeDir: "/tmp/example-home",
  };
  const deps = {
    run: async (argv: readonly string[], _options: CommandOptions): Promise<CommandResult> => {
      const key = [path.basename(argv[0] as string), ...argv.slice(1)].join(" ");
      calls.push(key);
      return {
        exitCode: 1,
        signal: null,
        stdout: "",
        stderr: "unexpected command",
        timedOut: false,
        aborted: false,
        truncated: false,
        ...responses[key],
      };
    },
    readFile: async (file: string) => options.files?.[file] ?? null,
    resolveExecutable: async (program: string) => (executables.has(program) ? `/opt/tools/bin/${program}` : null),
  };
  return { check: () => runPreRunChecks(target, deps), calls };
}

const levels = (checks: CheckResult[]) => checks.map((check) => `${check.id}:${check.level}`);
const HOOKS_FILE = `${CHECKOUT}/.codex/hooks.json`;
const CODEX_CONFIG = "/tmp/example-home/.codex/config.toml";

describe("pre-run checks", () => {
  it("passes a healthy setup and reports the version", async () => {
    const report = await harness({}).check();
    expect(report.entireVersion).toBe("0.13.2");
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(report.checks[1]).toMatchObject({ title: 'Profile "solo"', detail: "Reviewers: claude-code" });
  });

  it("blocks without Entire and skips what needs it", async () => {
    const { check, calls } = harness({ executables: [] });
    const report = await check();
    expect(levels(report.checks)).toEqual(["entire-missing:blocker"]);
    expect(report.checks[0]).toMatchObject({ title: "Entire not found", action: "install-entire" });
    expect(calls).toEqual([]);
  });

  it("warns when the version cannot be read", async () => {
    const report = await harness({ responses: { "entire version": { exitCode: 2, stderr: "boom\nmore" } } }).check();
    expect(report.checks[0]).toMatchObject({
      id: "entire-version-unknown",
      level: "warning",
      detail: "`entire version` failed: boom",
    });
    expect(report.entireVersion).toBeUndefined();
  });

  it("shows entire status warnings verbatim, one per message", async () => {
    const report = await harness({
      responses: {
        "entire status --json": { exitCode: 0, stdout: STATUS_JSON_WARNINGS },
        "entire status": { exitCode: 0, stdout: STATUS_PLAIN_WARNINGS },
      },
    }).check();
    expect(report.checks.filter((check) => check.id === "entire-status")).toEqual([
      {
        id: "entire-status",
        level: "warning",
        title: "Claude Code hooks out of date · run 'entire doctor'",
        detail: "Reported by entire status. Reviews may still work.",
        command: "entire doctor",
      },
    ]);
  });

  it("falls back to the JSON status when the plain output has no markers", async () => {
    const report = await harness({ responses: { "entire status --json": { exitCode: 0, stdout: STATUS_JSON_WARNINGS } } }).check();
    // The solo profile has no Codex reviewer, so Entire's Codex hooks state is not shown.
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:warning"]);
    expect(report.checks[2]?.title).toBe("Entire's claude-code hooks are out of date.");
    const withCodex = await harness({
      repo: { profile: "quick" },
      responses: { "entire status --json": { exitCode: 0, stdout: STATUS_JSON_WARNINGS } },
    }).check();
    expect(withCodex.checks.filter((check) => check.id !== "codex-trust-missing").map((check) => check.title)).toEqual([
      "Entire 0.13.2",
      'Profile "quick"',
      "Entire's claude-code hooks are out of date.",
      "Entire's Codex hooks are out of date",
    ]);
  });

  it("blocks without a profile and warns about an unknown one", async () => {
    const missing = await harness({ repo: {} }).check();
    expect(missing.checks.find((check) => check.id === "profile-missing")).toMatchObject({
      level: "blocker",
      action: "open-settings",
    });
    const unknown = await harness({ repo: { profile: "thorough" } }).check();
    expect(unknown.checks.find((check) => check.id === "profile-not-found")).toMatchObject({
      level: "warning",
      title: 'No profile named "thorough" found',
    });
    const unlisted = await harness({ responses: { "entire review --list": { exitCode: 1, stderr: "no settings" } } }).check();
    expect(unlisted.checks.find((check) => check.id === "profile-unknown")).toMatchObject({ level: "info" });
  });

  it("checks the configured programs in command mode", async () => {
    const report = await harness({
      repo: { mode: "command", command: ["scripts/review-gate", "run"], statusCommand: ["gate-status"] },
    }).check();
    expect(levels(report.checks)).toEqual(["entire:ok", "command-missing:blocker", "status-command-missing:warning", "entire-status:ok"]);
    const found = await harness({
      repo: { mode: "command", command: ["scripts/review-gate", "run"] },
      executables: ["entire", "scripts/review-gate"],
    }).check();
    expect(levels(found.checks)).toEqual(["entire:ok", "entire-status:ok"]);
  });
});

describe("Codex hook trust check", () => {
  const allEvents = ["session_start", "post_tool_use", "stop"];

  it("is skipped when Codex cannot review here", async () => {
    const report = await harness({ files: { [HOOKS_FILE]: HOOKS_JSON } }).check();
    expect(report.checks.some((check) => check.id.startsWith("codex"))).toBe(false);
  });

  it("says nothing when the trust is saved and Entire reports no Codex hook problem", async () => {
    const report = await harness({
      repo: { profile: "quick" },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents) },
    }).check();
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(report.codexTrustPath).toBe(CHECKOUT);
  });

  it("targets the workspace's own path when Codex has an entry for it", async () => {
    const worktree = "/tmp/example-repo-feature";
    const config = [codexConfig(CHECKOUT, allEvents), `[projects."${worktree}"]`, 'trust_level = "untrusted"'].join("\n");
    const { check } = harness({
      repo: { profile: "quick" },
      cwd: worktree,
      // In a worktree, Codex runs the main checkout's hooks file.
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: config },
    });
    const report = await check();
    expect(report.checks.at(-1)).toMatchObject({
      id: "codex-trust-missing",
      command: `cd '${worktree}' && codex`,
    });
    expect(report.checks.at(-1)?.detail).toContain(`Codex does not trust ${worktree}.`);
    expect(report.checks.at(-1)?.detail).toContain(`Codex has its own entry for ${worktree}`);
    expect(report.codexTrustPath).toBe(worktree);
  });

  it("warns about missing trust with a copyable command", async () => {
    const partly = await harness({
      repo: { profile: "quick" },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, ["stop"]) },
    }).check();
    expect(partly.checks.at(-1)).toMatchObject({
      id: "codex-trust-missing",
      level: "warning",
      title: "Codex hook trust is not saved",
      command: `cd '${CHECKOUT}' && codex`,
    });
    expect(partly.checks.at(-1)?.detail).toMatch(/^2 of 3 hooks are not trusted\./);
    const untrusted = await harness({
      repo: { profile: "quick" },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig("/tmp/other", allEvents, false) },
    }).check();
    expect(untrusted.checks.at(-1)?.detail).toMatch(/^Codex does not trust this repository\. 3 of 3 hooks/);
    const noConfig = await harness({ repo: { profile: "quick" }, files: { [HOOKS_FILE]: HOOKS_JSON } }).check();
    expect(noConfig.checks.at(-1)).toMatchObject({ id: "codex-trust-missing" });
  });

  it("reports what it cannot check as info", async () => {
    const report = await harness({ repo: { profile: "quick" }, files: { [HOOKS_FILE]: "{ nope" } }).check();
    expect(report.checks.at(-1)).toMatchObject({ id: "codex-trust-unknown", level: "info" });
  });
});

describe("Codex hooks reported by entire status", () => {
  const allEvents = ["session_start", "post_tool_use", "stop"];
  const MAIN_HOOKS = `${CHECKOUT}/.codex/hooks.json`;
  const WORKTREE_HOOKS = `${WORKTREE}/.codex/hooks.json`;
  const inWorktree = (options: { codexHooks?: Record<string, unknown>; plain?: string; files?: Record<string, string>; profile?: string }) =>
    harness({
      cwd: WORKTREE,
      repo: { profile: options.profile ?? "quick" },
      responses: {
        "entire status --json": { exitCode: 0, stdout: statusJsonWithCodexHooks(options.codexHooks ?? CODEX_HOOKS_WORKTREE) },
        ...(options.plain ? { "entire status": { exitCode: 0, stdout: options.plain } } : {}),
      },
      files: { [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents), ...options.files },
    }).check();

  it("says nothing when the worktree's hooks match the main checkout's", async () => {
    // Same hooks, formatted differently.
    const pretty = JSON.stringify(JSON.parse(HOOKS_JSON), null, 2);
    const report = await inWorktree({ files: { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: pretty } });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(report.codexTrustPath).toBe(CHECKOUT);
  });

  it("warns when the worktree's hooks differ, naming both files", async () => {
    const report = await inWorktree({ files: { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: HOOKS_JSON_CHANGED } });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks-worktree:warning"]);
    expect(report.checks[2]).toEqual({
      id: "codex-hooks-worktree",
      level: "warning",
      title: "This worktree's Codex hooks differ from the main checkout's",
      detail: `Codex runs the hooks in ${MAIN_HOOKS}, not ${WORKTREE_HOOKS}, so Entire records Codex reviewers according to the main checkout's file. To use this worktree's version, update the main checkout's file to match, then run codex once in this repo and accept the prompts.`,
      command: `cd '${CHECKOUT}' && codex`,
    });
  });

  it("compares files that are not JSON by their text", async () => {
    const same = await inWorktree({ files: { [MAIN_HOOKS]: "{ nope", [WORKTREE_HOOKS]: "{ nope" } });
    expect(same.checks.some((check) => check.id === "codex-hooks-worktree")).toBe(false);
    const different = await inWorktree({ files: { [MAIN_HOOKS]: "{ nope", [WORKTREE_HOOKS]: HOOKS_JSON } });
    expect(different.checks.find((check) => check.id === "codex-hooks-worktree")?.level).toBe("warning");
  });

  it("reports an unreadable file as info", async () => {
    const report = await inWorktree({ files: { [WORKTREE_HOOKS]: HOOKS_JSON } });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:info"]);
    expect(report.checks[2]).toEqual({
      id: "codex-hooks",
      level: "info",
      title: "Could not compare this worktree's Codex hooks",
      detail: `Codex runs the hooks in ${MAIN_HOOKS}, not ${WORKTREE_HOOKS}. Entire Reviews could not read ${MAIN_HOOKS}, so it cannot tell whether the two match.`,
    });
    const ownUnreadable = await inWorktree({ files: { [MAIN_HOOKS]: HOOKS_JSON } });
    expect(ownUnreadable.checks[2]?.detail).toContain(`could not read ${WORKTREE_HOOKS}`);
  });

  it("checks trust against the main checkout's hooks file in a worktree", async () => {
    // The worktree's own file has an extra hook and no trust; Codex runs the main checkout's.
    const extra = JSON.stringify({
      hooks: { ...JSON.parse(HOOKS_JSON).hooks, UserPromptSubmit: [{ hooks: [{ type: "command", command: "true" }] }] },
    });
    const report = await inWorktree({ files: { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: extra } });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks-worktree:warning"]);
    // Without a codex_hooks object, the main checkout's file is still the one checked.
    const noIssue = await harness({
      cwd: WORKTREE,
      repo: { profile: "quick" },
      files: { [MAIN_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents) },
    }).check();
    expect(levels(noIssue.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    const untrusted = await harness({
      cwd: WORKTREE,
      repo: { profile: "quick" },
      files: { [MAIN_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, ["stop"]) },
    }).check();
    expect(untrusted.checks.at(-1)?.detail).toMatch(/^2 of 3 hooks are not trusted\./);
  });

  it("reports hooks Entire finds without approval only when the plugin's own check passes", async () => {
    const codexHooks = { state: "trust_review_needed", discovered_path: MAIN_HOOKS, missing_approvals: ["Stop"] };
    const plain = "● Enabled\n  ! 1 Codex hook(s) need approval · open /hooks\n";
    const report = await harness({
      repo: { profile: "quick" },
      responses: {
        "entire status --json": { exitCode: 0, stdout: statusJsonWithCodexHooks(codexHooks) },
        "entire status": { exitCode: 0, stdout: plain },
      },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents) },
    }).check();
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-trust-missing:warning"]);
    expect(report.checks.at(-1)?.detail).toBe(
      "Entire reports that Codex has no approval saved for 1 hook in .codex/hooks.json. Codex reviewers will run, but Entire will not record them. Run codex once in this repo and accept the prompts.",
    );
    const partly = await harness({
      repo: { profile: "quick" },
      responses: { "entire status --json": { exitCode: 0, stdout: statusJsonWithCodexHooks(codexHooks) } },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, ["stop"]) },
    }).check();
    expect(partly.checks.at(-1)?.detail).toMatch(/^2 of 3 hooks are not trusted\. Codex reviewers will run/);
  });

  it("keeps Entire's missing approvals when the plugin cannot read or parse the hooks file", async () => {
    const codexHooks = { state: "trust_review_needed", worktree_path: MAIN_HOOKS, discovered_path: MAIN_HOOKS, missing_approvals: ["Stop", "SessionStart"] };
    const plain = "● Enabled\n  ! 2 Codex hook(s) need approval · open /hooks\n";
    const run = (files: Record<string, string>, repo: Record<string, unknown> = { profile: "quick" }) =>
      harness({
        repo,
        responses: {
          "entire status --json": { exitCode: 0, stdout: statusJsonWithCodexHooks(codexHooks) },
          "entire status": { exitCode: 0, stdout: plain },
        },
        files: { [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents), ...files },
      }).check();
    const expected = {
      id: "codex-trust-missing",
      level: "warning",
      title: "Codex hook trust is not saved",
      detail:
        "Entire reports that Codex has no approval saved for 2 hooks in .codex/hooks.json. Codex reviewers will run, but Entire will not record them. Run codex once in this repo and accept the prompts.",
      command: `cd '${CHECKOUT}' && codex`,
    };
    const unreadable = await run({});
    expect(levels(unreadable.checks)).toEqual(["entire:ok", "profile:ok", "codex-trust-missing:warning"]);
    expect(unreadable.checks.at(-1)).toEqual(expected);
    const malformed = await run({ [MAIN_HOOKS]: "{ nope" });
    expect(malformed.checks.at(-1)).toEqual(expected);
    const empty = await run({ [MAIN_HOOKS]: JSON.stringify({ hooks: {} }) });
    expect(empty.checks.at(-1)).toEqual(expected);
    // Without a known profile (command mode) it is still reported.
    const command = await run({}, { mode: "command", command: ["entire", "review"] });
    expect(command.checks.at(-1)).toEqual(expected);
  });

  it("counts only approvals saved for the hooks file Codex runs", async () => {
    // Trust was approved for the worktree's copy only; Codex runs the main checkout's file.
    const report = await inWorktree({
      files: {
        [MAIN_HOOKS]: HOOKS_JSON,
        [WORKTREE_HOOKS]: HOOKS_JSON,
        [CODEX_CONFIG]: [codexConfig(WORKTREE, allEvents, false), `[projects."${CHECKOUT}"]`, 'trust_level = "trusted"'].join("\n"),
      },
    });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok", "codex-trust-missing:warning"]);
    expect(report.checks.at(-1)?.detail).toMatch(/^3 of 3 hooks are not trusted\./);
  });

  it("adds the JSON's warnings that Entire's plain lines miss", async () => {
    // The only plain line is a Codex hooks line; the JSON says Entire is not enabled.
    const report = await harness({
      responses: {
        "entire status --json": {
          exitCode: 0,
          stdout: JSON.stringify({ enabled: false, codex_hooks: { state: "trust_review_needed", missing_approvals: ["Stop"] } }),
        },
        "entire status": { exitCode: 0, stdout: "● Enabled\n  ! 1 Codex hook(s) need approval · open /hooks\n" },
      },
    }).check();
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:warning"]);
    expect(report.checks[2]?.title).toBe("Entire is not enabled in this repository.");
    // Different agents from the two forms are both kept; the same agent appears once.
    const both = await harness({
      responses: {
        "entire status --json": { exitCode: 0, stdout: JSON.stringify({ enabled: true, hooks_outdated: ["claude-code", "opencode"] }) },
        "entire status": { exitCode: 0, stdout: STATUS_PLAIN_WARNINGS },
      },
    }).check();
    expect(both.checks.filter((check) => check.id === "entire-status").map((check) => check.title)).toEqual([
      "Claude Code hooks out of date · run 'entire doctor'",
      "Entire's opencode hooks are out of date.",
    ]);
  });

  it("reports outdated Codex hooks once when both sections mean the same file", async () => {
    const codexHooks = { state: "out_of_date", worktree_path: MAIN_HOOKS, discovered_path: MAIN_HOOKS, missing_hooks: ["SessionEnd"] };
    const json = JSON.stringify({ enabled: true, hooks_outdated: ["codex"], codex_hooks: codexHooks });
    const plain = [
      "● Enabled",
      "  ! Codex hooks out of date · run 'entire doctor'",
      "  ! Codex-discovered hooks are out of date · run 'entire doctor'",
    ].join("\n");
    const files = { [MAIN_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents) };
    const main = await harness({
      repo: { profile: "quick" },
      responses: { "entire status --json": { exitCode: 0, stdout: json }, "entire status": { exitCode: 0, stdout: plain } },
      files,
    }).check();
    expect(levels(main.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:warning"]);
    const jsonOnly = await harness({ repo: { profile: "quick" }, responses: { "entire status --json": { exitCode: 0, stdout: json } }, files }).check();
    expect(levels(jsonOnly.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:warning"]);
    // In a worktree the two sections are about different files, so both stay.
    const worktree = await harness({
      cwd: WORKTREE,
      repo: { profile: "quick" },
      responses: {
        "entire status --json": {
          exitCode: 0,
          stdout: JSON.stringify({ enabled: true, hooks_outdated: ["codex"], codex_hooks: { ...codexHooks, worktree_path: WORKTREE_HOOKS } }),
        },
        "entire status": { exitCode: 0, stdout: plain },
      },
      files,
    }).check();
    expect(levels(worktree.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:warning", "codex-hooks:warning"]);
    expect(worktree.checks[2]?.title).toBe("Codex hooks out of date · run 'entire doctor'");
  });

  it("still shows a new state when one of its optional fields changed type", async () => {
    const report = await inWorktree({
      codexHooks: { state: "something_new", worktree_path: WORKTREE_HOOKS, discovered_path: MAIN_HOOKS, missing_hooks: "SessionEnd" },
      files: { [MAIN_HOOKS]: HOOKS_JSON },
    });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:info"]);
    expect(report.checks[2]?.title).toBe('Entire reports the Codex hooks as "something new"');
  });

  it("never falls back to a worktree's own hooks file when Codex runs the main checkout's", async () => {
    // Entire names no file here (its JSON has no codex_hooks), and the main checkout has no hooks file.
    const run = (config: string) =>
      harness({
        cwd: WORKTREE,
        commonDir: `${CHECKOUT}/.git`,
        repo: { profile: "quick" },
        files: { [WORKTREE_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: config },
      }).check();
    const expected = {
      id: "codex-hooks-missing",
      level: "warning",
      title: "Codex runs no Entire hooks in this worktree",
      detail: `In a worktree, Codex loads the hooks in ${MAIN_HOOKS}, and that file does not exist. Codex reviewers will run, but Entire will not record them. Run entire doctor for the fix.`,
      command: "entire doctor",
    };
    // Complete approvals for the worktree's copy do not hide it.
    const approved = await run(codexConfig(WORKTREE, allEvents));
    expect(levels(approved.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok", "codex-hooks-missing:warning"]);
    expect(approved.checks.at(-1)).toEqual(expected);
    // Missing approvals for hooks Codex never runs are not reported.
    const unapproved = await run(codexConfig(CHECKOUT, []));
    expect(unapproved.checks.at(-1)).toEqual(expected);
  });

  it("keeps the missing-hooks warning when the profile is unknown but the worktree has Entire's hooks", async () => {
    // A custom command, so no profile is parsed; Entire reports no Codex hooks diagnostic.
    const run = (files: Record<string, string>, repo: Record<string, unknown> = { mode: "command", command: ["entire", "review", "--profile", "quick"] }, responses: Responses = {}) =>
      harness({
        cwd: WORKTREE,
        commonDir: `${CHECKOUT}/.git`,
        repo,
        executables: ["entire"],
        responses: { "entire status --json": { exitCode: 0, stdout: JSON.stringify({ enabled: true, agents: ["Codex"] }) }, ...responses },
        files: { [CODEX_CONFIG]: codexConfig(WORKTREE, allEvents), ...files },
      }).check();
    const reviewerCase = await run({ [WORKTREE_HOOKS]: HOOKS_JSON });
    expect(levels(reviewerCase.checks)).toEqual(["entire:ok", "entire-status:ok", "codex-hooks-missing:warning"]);
    expect(reviewerCase.checks.at(-1)?.title).toBe("Codex runs no Entire hooks in this worktree");
    // The same when Entire's profile list cannot be read.
    const unlisted = await run({ [WORKTREE_HOOKS]: HOOKS_JSON }, { profile: "quick" }, { "entire review --list": { exitCode: 1, stderr: "no settings" } });
    expect(levels(unlisted.checks)).toEqual(["entire:ok", "profile-unknown:info", "entire-status:ok", "codex-hooks-missing:warning"]);
    // Nothing shows Codex is in use: no hooks file, or one without Entire's hooks.
    expect(levels((await run({})).checks)).toEqual(["entire:ok", "entire-status:ok"]);
    const userHooks = JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: "command", command: "say done" }] }] } });
    expect(levels((await run({ [WORKTREE_HOOKS]: userHooks })).checks)).toEqual(["entire:ok", "entire-status:ok"]);
    // A file Entire names but the plugin cannot read is reported whatever the profile.
    const named = await run(
      {},
      undefined,
      {
        "entire status --json": {
          exitCode: 0,
          stdout: statusJsonWithCodexHooks({ state: "out_of_date", worktree_path: WORKTREE_HOOKS, discovered_path: MAIN_HOOKS }),
        },
      },
    );
    expect(levels(named.checks)).toEqual(["entire:ok", "codex-hooks:warning", "codex-trust-unknown:info"]);
  });

  it("uses a bare repository's worktree's own hooks file", async () => {
    // The settings key is the shared git directory: there is no main checkout to hold hooks.
    const bare = "/tmp/example-bare.git";
    const report = await harness({
      cwd: WORKTREE,
      repoKey: bare,
      commonDir: bare,
      repo: { profile: "quick" },
      files: { [WORKTREE_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(WORKTREE, ["stop"]) },
    }).check();
    expect(report.checks.at(-1)).toMatchObject({ id: "codex-trust-missing" });
    expect(report.checks.at(-1)?.detail).toMatch(/2 of 3 hooks are not trusted\./);
  });

  it("starts Codex in a bare repository's worktree to save trust when Codex has no entry for it", async () => {
    const bare = "/tmp/example-bare.git";
    const report = await harness({
      cwd: WORKTREE,
      repoKey: bare,
      commonDir: bare,
      repo: { profile: "quick" },
      // Hook records only, no project entry for the worktree or the bare repository.
      files: { [WORKTREE_HOOKS]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(WORKTREE, ["stop"], false) },
    }).check();
    expect(report.checks.at(-1)).toMatchObject({ id: "codex-trust-missing", command: `cd '${WORKTREE}' && codex` });
    expect(report.checks.at(-1)?.detail).toBe(
      "Codex does not trust this repository. 2 of 3 hooks are not trusted. Codex reviewers will run, but Entire will not record them. Run codex once in this repo and accept the prompts.",
    );
    expect(report.codexTrustPath).toBe(WORKTREE);
  });

  it("keeps Entire's missing approvals on every path, also next to the plugin's own reasons", async () => {
    const codexHooks = { state: "trust_review_needed", discovered_path: MAIN_HOOKS, missing_approvals: ["Stop"] };
    const run = (files: Record<string, string>) =>
      harness({
        repo: { profile: "quick" },
        responses: { "entire status --json": { exitCode: 0, stdout: statusJsonWithCodexHooks(codexHooks) } },
        files: { [HOOKS_FILE]: HOOKS_JSON, ...files },
      }).check();
    const entireReason = "Entire reports that Codex has no approval saved for 1 hook in .codex/hooks.json.";
    // No Codex config: the plugin's reason, then Entire's.
    const noConfig = await run({});
    expect(levels(noConfig.checks)).toEqual(["entire:ok", "profile:ok", "codex-trust-missing:warning"]);
    expect(noConfig.checks.at(-1)?.detail).toMatch(new RegExp(`^Codex has no config file yet\\. ${entireReason.replace(/\./g, "\\.")}`));
    // The project is not trusted, though every hook has a record.
    const untrustedProject = await run({ [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents, false) });
    expect(levels(untrustedProject.checks)).toEqual(["entire:ok", "profile:ok", "codex-trust-missing:warning"]);
    expect(untrustedProject.checks.at(-1)?.detail).toContain(`Codex does not trust this repository. ${entireReason}`);
    // The plugin's own hook count is kept instead of a second, possibly different count.
    const partly = await run({ [CODEX_CONFIG]: codexConfig(CHECKOUT, ["stop"]) });
    expect(levels(partly.checks)).toEqual(["entire:ok", "profile:ok", "codex-trust-missing:warning"]);
    expect(partly.checks.at(-1)?.detail).toMatch(/^2 of 3 hooks are not trusted\. Codex reviewers will run/);
  });

  it("leaves out Entire's outdated Codex hooks when the profile has no Codex reviewer", async () => {
    const profileLine = { id: "entire-status", level: "ok", title: "entire status reports no warnings for this profile" };
    const codexHooks = { state: "out_of_date", worktree_path: MAIN_HOOKS, discovered_path: MAIN_HOOKS };
    const plain = [
      "● Enabled",
      "  ! Codex hooks out of date · run 'entire doctor'",
      "  ! Codex-discovered hooks are out of date · run 'entire doctor'",
    ].join("\n");
    const run = (json: Record<string, unknown>, plainOutput?: string) =>
      harness({
        responses: {
          "entire status --json": { exitCode: 0, stdout: JSON.stringify({ enabled: true, ...json }) },
          ...(plainOutput ? { "entire status": { exitCode: 0, stdout: plainOutput } } : {}),
        },
      }).check();
    // The solo profile has no Codex reviewer.
    const jsonOnly = await run({ hooks_outdated: ["codex"], codex_hooks: codexHooks });
    expect(levels(jsonOnly.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(jsonOnly.checks[2]).toMatchObject(profileLine);
    const both = await run({ hooks_outdated: ["codex"], codex_hooks: codexHooks }, plain);
    expect(levels(both.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(both.checks[2]).toMatchObject(profileLine);
    const outdatedOnly = await run({ hooks_outdated: ["codex"] });
    expect(outdatedOnly.checks[2]).toMatchObject(profileLine);
    // Other agents' warnings stay.
    const others = await run({ hooks_outdated: ["claude-code", "codex"], codex_hooks: codexHooks });
    expect(others.checks.filter((check) => check.id === "entire-status").map((check) => check.title)).toEqual([
      "Entire's claude-code hooks are out of date.",
    ]);
  });

  it("does not claim a clean status when it leaves out a Codex hooks problem", async () => {
    const report = await harness({
      responses: {
        "entire status --json": {
          exitCode: 0,
          stdout: statusJsonWithCodexHooks({ state: "trust_review_needed", discovered_path: MAIN_HOOKS, missing_approvals: ["Stop"] }),
        },
        "entire status": { exitCode: 0, stdout: "● Enabled\n  ! 1 Codex hook(s) need approval · open /hooks\n" },
      },
    }).check();
    // The solo profile has no Codex reviewer.
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
    expect(report.checks[2]).toEqual({
      id: "entire-status",
      level: "ok",
      title: "entire status reports no warnings for this profile",
      detail: "It reports a problem with Entire's Codex hooks, and this profile has no Codex reviewers.",
    });
  });

  it("maps known states to the plugin's wording and replaces Entire's line", async () => {
    const report = await inWorktree({
      codexHooks: {
        state: "inactive_in_worktree",
        worktree_path: WORKTREE_HOOKS,
        discovered_path: MAIN_HOOKS,
        project_layer_path: `${WORKTREE}/.codex`,
      },
      plain: "● Enabled\n  ! Codex hooks are not active in this worktree · run 'entire doctor'\n",
      files: { [WORKTREE_HOOKS]: HOOKS_JSON },
    });
    // Codex does not run Entire's hooks here, so their trust is not checked.
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:warning"]);
    expect(report.checks[2]).toEqual({
      id: "codex-hooks",
      level: "warning",
      title: "Entire's Codex hooks are not active in this worktree",
      detail: `Codex runs the hooks in ${MAIN_HOOKS}, not ${WORKTREE_HOOKS}, and that file has no Entire hooks. Codex reviewers will run, but Entire will not record them. Run entire doctor for the fix.`,
      command: "entire doctor",
    });
    const outdated = await inWorktree({
      codexHooks: { state: "out_of_date", worktree_path: WORKTREE_HOOKS, discovered_path: MAIN_HOOKS, missing_hooks: ["SessionEnd"] },
      plain: "● Enabled\n  ! Codex-discovered hooks are out of date · run 'entire doctor'\n",
      files: { [MAIN_HOOKS]: HOOKS_JSON },
    });
    expect(levels(outdated.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:warning"]);
    expect(outdated.checks[2]).toMatchObject({
      title: "Entire's Codex hooks are out of date",
      detail: `Some of Entire's current hooks are missing from ${MAIN_HOOKS} (SessionEnd), so Entire may not record Codex reviewers fully. Run entire doctor for the fix, then run codex once in this repo and accept the prompts.`,
      command: "entire doctor",
    });
  });

  it("shows an unknown state as info, or as Entire's warning when Entire marks it", async () => {
    const codexHooks = { state: "something_new", worktree_path: WORKTREE_HOOKS, discovered_path: MAIN_HOOKS };
    const files = { [MAIN_HOOKS]: HOOKS_JSON };
    const quiet = await inWorktree({ codexHooks, files });
    expect(levels(quiet.checks)).toEqual(["entire:ok", "profile:ok", "codex-hooks:info"]);
    expect(quiet.checks[2]).toEqual({
      id: "codex-hooks",
      level: "info",
      title: 'Entire reports the Codex hooks as "something new"',
      detail: "Entire Reviews does not know this state. Run entire doctor for details.",
      command: "entire doctor",
    });
    const marked = await inWorktree({
      codexHooks,
      files,
      plain: "● Enabled\n  ! Codex hooks need something new · run 'entire doctor'\n",
    });
    expect(levels(marked.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:warning"]);
    expect(marked.checks[2]).toMatchObject({ title: "Codex hooks need something new · run 'entire doctor'", command: "entire doctor" });
  });

  it("keeps Entire's other warnings next to a Codex hooks item", async () => {
    const report = await inWorktree({
      plain: "● Enabled\n  ! Claude Code hooks out of date · run 'entire doctor'\n",
      files: { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: HOOKS_JSON_CHANGED },
    });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:warning", "codex-hooks-worktree:warning"]);
  });

  it("skips Codex hook states when the profile has no Codex reviewer", async () => {
    const report = await inWorktree({ profile: "solo", files: { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: HOOKS_JSON_CHANGED } });
    expect(levels(report.checks)).toEqual(["entire:ok", "profile:ok", "entire-status:ok"]);
  });
});

describe("Entire's Codex hooks in a file", () => {
  it("are found by Entire's hook command, also in a file that is not JSON", () => {
    expect(hasEntireCodexHooks(HOOKS_JSON)).toBe(true);
    expect(hasEntireCodexHooks(`{"hooks":{"Stop":[{"hooks":[{"command":"sh -c 'command -v entire && entire hooks codex stop'"}]}]}}`)).toBe(true);
    expect(hasEntireCodexHooks("{ entire hooks codex stop")).toBe(true);
    expect(hasEntireCodexHooks('{"hooks":{"Stop":[{"hooks":[{"command":"say done"}]}]}}')).toBe(false);
    expect(hasEntireCodexHooks(null)).toBe(false);
  });
});

describe("shell quoting for copyable commands", () => {
  it("quotes paths so nothing in them runs", () => {
    expect(shellQuote("/Users/you/dev/it's api")).toBe("'/Users/you/dev/it'\\''s api'");
    expect(codexTrustCommand("/tmp/a $(b)")).toBe("cd '/tmp/a $(b)' && codex");
  });
});
