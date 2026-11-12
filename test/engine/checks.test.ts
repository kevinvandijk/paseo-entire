import path from "node:path";
import { describe, expect, it } from "vitest";
import type { CheckResult } from "../../shared/run-state";
import { repoSettingsSchema } from "../../shared/settings";
import { type CheckTarget, codexTrustCommand, runPreRunChecks, shellQuote } from "../../server/engine/checks";
import type { CommandOptions, CommandResult } from "../../server/engine/command";
import {
  CHECKOUT,
  HOOKS_JSON,
  PROFILE_LIST,
  STATUS_JSON_CLEAN,
  STATUS_JSON_WARNINGS,
  STATUS_PLAIN_WARNINGS,
  codexConfig,
} from "../fixtures/entire";

type Responses = Record<string, Partial<CommandResult>>;

function harness(options: {
  responses?: Responses;
  files?: Record<string, string>;
  executables?: string[];
  repo?: Record<string, unknown>;
  cwd?: string;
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
    repoKey: CHECKOUT,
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
    expect(report.checks.filter((check) => check.id === "entire-status").map((check) => check.title)).toEqual([
      "Entire's claude-code hooks are out of date.",
      "Entire's Codex hooks: out of date.",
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

  it("reports saved trust as possibly stale, never as confirmed", async () => {
    const report = await harness({
      repo: { profile: "quick" },
      files: { [HOOKS_FILE]: HOOKS_JSON, [CODEX_CONFIG]: codexConfig(CHECKOUT, allEvents) },
    }).check();
    expect(report.checks.at(-1)).toMatchObject({
      id: "codex-trust-unverified",
      level: "info",
      title: "Codex hook trust is saved, but may be stale",
      command: `cd '${CHECKOUT}' && codex`,
    });
    expect(report.codexTrustPath).toBe(CHECKOUT);
  });

  it("targets the workspace's own path when Codex has an entry for it", async () => {
    const worktree = "/tmp/example-repo-feature";
    const config = [codexConfig(CHECKOUT, allEvents), `[projects."${worktree}"]`, 'trust_level = "untrusted"'].join("\n");
    const { check } = harness({
      repo: { profile: "quick" },
      cwd: worktree,
      files: { [`${worktree}/.codex/hooks.json`]: HOOKS_JSON, [CODEX_CONFIG]: config },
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

describe("shell quoting for copyable commands", () => {
  it("quotes paths so nothing in them runs", () => {
    expect(shellQuote("/Users/you/dev/it's api")).toBe("'/Users/you/dev/it'\\''s api'");
    expect(codexTrustCommand("/tmp/a $(b)")).toBe("cd '/tmp/a $(b)' && codex");
  });
});
