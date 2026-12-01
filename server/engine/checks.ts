import path from "node:path";
import type { CheckResult } from "../../shared/run-state";
import type { RepoSettings } from "../../shared/settings";
import { type CommandRunner, commandFailureReason } from "./command";
import { codexConfigPath, codexTrustPath, evaluateCodexTrust } from "./codex-trust";
import {
  type ReviewProfile,
  parseEntireStatusJson,
  parseEntireVersion,
  parseProfileList,
  plainStatusWarnings,
  statusWarnings,
} from "./entire-cli";

/**
 * Checks before a review (ids, levels and copy as in the v0.1 UI spec): Entire installed and its
 * version, `entire status` warnings, the profile, the configured programs, and Codex hook trust.
 * Only `blocker` items prevent a start.
 */

export interface CheckTarget {
  /** The checkout the review runs in. */
  cwd: string;
  /** The repository's main checkout (settings key), where Codex saves trust. */
  repoKey: string;
  repo: RepoSettings;
  /** The environment review commands run with (effective PATH included). */
  env: NodeJS.ProcessEnv;
  homeDir: string;
}

export interface CheckDependencies {
  run: CommandRunner;
  /** File contents, or null when the file does not exist or cannot be read. */
  readFile(file: string): Promise<string | null>;
  resolveExecutable(program: string, options: { pathValue: string | undefined; cwd: string }): Promise<string | null>;
}

export interface CheckReport {
  checks: CheckResult[];
  entireVersion?: string;
  /** The directory a `cd '…' && codex` command should target to save Codex trust. */
  codexTrustPath: string;
}

const ENTIRE_TIMEOUT_MS = 20_000;

/** A POSIX shell single-quoted word: nothing inside can run when the line is pasted. */
export function shellQuote(value: string): string {
  return `'${value.split("'").join("'\\''")}'`;
}

export function codexTrustCommand(mainCheckout: string): string {
  return `cd ${shellQuote(mainCheckout)} && codex`;
}

function item(check: CheckResult): CheckResult {
  return Object.fromEntries(Object.entries(check).filter(([, value]) => value !== undefined)) as CheckResult;
}

async function checkEntire(target: CheckTarget, deps: CheckDependencies) {
  const entire = await deps.resolveExecutable("entire", { pathValue: target.env.PATH, cwd: target.cwd });
  if (!entire) {
    return {
      entire: null,
      check: item({
        id: "entire-missing",
        level: "blocker",
        title: "Entire not found",
        detail:
          "Entire Reviews could not find the entire command on the daemon's PATH. Install Entire, or add its folder to Extra PATH entries in the settings.",
        action: "install-entire",
      }),
    };
  }
  const version = await deps.run([entire, "version"], { cwd: target.cwd, env: target.env, timeoutMs: ENTIRE_TIMEOUT_MS });
  const parsed = version.exitCode === 0 ? parseEntireVersion(version.stdout) : undefined;
  return {
    entire,
    version: parsed,
    check: parsed
      ? item({ id: "entire", level: "ok", title: `Entire ${parsed}`, detail: entire })
      : item({
          id: "entire-version-unknown",
          level: "warning",
          title: "Could not read Entire's version",
          detail: `\`entire version\` failed: ${commandFailureReason(version)}`,
        }),
  };
}

async function checkPrograms(target: CheckTarget, deps: CheckDependencies): Promise<CheckResult[]> {
  const checks: CheckResult[] = [];
  const programs: [string, string, readonly string[] | undefined, CheckResult["level"]][] = [
    ["command-missing", "The review command was not found", target.repo.mode === "command" ? target.repo.command : undefined, "blocker"],
    ["status-command-missing", "The status command was not found", target.repo.statusCommand, "warning"],
  ];
  for (const [id, title, argv, level] of programs) {
    const program = argv?.[0];
    if (!program) continue;
    if (await deps.resolveExecutable(program, { pathValue: target.env.PATH, cwd: target.cwd })) continue;
    checks.push(
      item({
        id,
        level,
        title,
        detail: program.includes("/")
          ? `${program} does not exist in this checkout or is not executable.`
          : `${program} is not on the PATH the review runs with. Add its folder to Extra PATH entries in the settings.`,
        action: "open-settings",
      }),
    );
  }
  return checks;
}

const RUN_COMMAND = /run\s+[`'"]([^`'"]+)[`'"]/;

async function checkStatus(entire: string, target: CheckTarget, deps: CheckDependencies): Promise<CheckResult[]> {
  const options = { cwd: target.cwd, env: target.env, timeoutMs: ENTIRE_TIMEOUT_MS };
  const [json, plain] = await Promise.all([
    deps.run([entire, "status", "--json"], options),
    deps.run([entire, "status"], options),
  ]);
  // Entire's own lines are shown verbatim; the JSON catches warnings when that format changes.
  const verbatim = plain.exitCode === 0 ? plainStatusWarnings(plain.stdout) : [];
  const status = json.exitCode === 0 ? parseEntireStatusJson(json.stdout) : undefined;
  const messages = verbatim.length > 0 ? verbatim : status ? statusWarnings(status) : [];
  if (messages.length === 0) {
    if (plain.exitCode !== 0 && !status) {
      return [
        item({
          id: "entire-status",
          level: "warning",
          title: "Could not read entire status",
          detail: `\`entire status\` failed: ${commandFailureReason(plain)}`,
        }),
      ];
    }
    return [item({ id: "entire-status", level: "ok", title: "entire status reports no warnings" })];
  }
  return messages.map((message) =>
    item({
      id: "entire-status",
      level: "warning",
      title: message,
      detail: "Reported by entire status. Reviews may still work.",
      command: RUN_COMMAND.exec(message)?.[1],
    }),
  );
}

async function checkProfile(
  entire: string,
  target: CheckTarget,
  deps: CheckDependencies,
): Promise<{ check?: CheckResult; profile?: ReviewProfile }> {
  if (target.repo.mode === "command") return {};
  const name = target.repo.profile;
  if (!name) {
    return {
      check: item({
        id: "profile-missing",
        level: "blocker",
        title: "No review profile set",
        detail: "Choose the Entire review profile to run in the settings. Without one, Entire may start its interactive setup.",
        action: "open-settings",
      }),
    };
  }
  const list = await deps.run([entire, "review", "--list"], { cwd: target.cwd, env: target.env, timeoutMs: ENTIRE_TIMEOUT_MS });
  if (list.exitCode !== 0) {
    return {
      check: item({
        id: "profile-unknown",
        level: "info",
        title: "Could not list Entire's review profiles",
        detail: `\`entire review --list\` failed: ${commandFailureReason(list)}`,
      }),
    };
  }
  const profile = parseProfileList(list.stdout).find((entry) => entry.name === name);
  if (!profile) {
    return {
      check: item({
        id: "profile-not-found",
        level: "warning",
        title: `No profile named "${name}" found`,
        detail:
          "Entire reads review profiles from .entire/settings.json and .entire/settings.local.json. Check the name in the settings.",
        action: "open-settings",
      }),
    };
  }
  const reviewers = profile.reviewerAgents.length > 0 ? `Reviewers: ${profile.reviewerAgents.join(", ")}` : undefined;
  return { check: item({ id: "profile", level: "ok", title: `Profile "${name}"`, detail: reviewers }), profile };
}

async function checkCodexTrust(
  target: CheckTarget,
  deps: CheckDependencies,
  profile: ReviewProfile | undefined,
): Promise<{ check?: CheckResult; trustPath: string }> {
  const configText = await deps.readFile(codexConfigPath(target.env, target.homeDir));
  const trustPath = codexTrustPath(configText, target.cwd, target.repoKey);
  const command = codexTrustCommand(trustPath);
  const named = trustPath === target.repoKey ? "" : ` Codex has its own entry for ${trustPath}, which it reads before the repository's.`;
  const hooksText = await deps.readFile(path.join(target.cwd, ".codex", "hooks.json"));
  const profileHasCodex = profile?.reviewerAgents.includes("codex") === true;
  // Only relevant when Codex reviewers can run here.
  if (hooksText === null && !profileHasCodex) return { trustPath };
  if (profile && profile.reviewerAgents.length > 0 && !profileHasCodex) return { trustPath };

  const unknown = (reason: string) =>
    item({
      id: "codex-trust-unknown",
      level: "info",
      title: "Could not check Codex hook trust",
      detail: `${reason} If Codex reviewers are missing from results, run codex once in this repo and accept the prompts.`,
      command,
    });
  const missing = (reason: string) =>
    item({
      id: "codex-trust-missing",
      level: "warning",
      title: "Codex hook trust is not saved",
      detail: `${reason}${named} Codex reviewers will run, but Entire will not record them. Run codex once in this repo and accept the prompts.`,
      command,
    });

  if (hooksText === null) {
    return { trustPath, check: missing("This checkout has no .codex/hooks.json, so Entire's Codex hooks are not installed here.") };
  }
  let hooksJson: unknown;
  try {
    hooksJson = JSON.parse(hooksText);
  } catch {
    return { trustPath, check: unknown(".codex/hooks.json is not valid JSON.") };
  }
  if (configText === null) return { trustPath, check: missing("Codex has no config file yet.") };
  const trust = evaluateCodexTrust({ configText, hooksJson, checkout: target.cwd, mainCheckout: target.repoKey });
  if (trust.totalHooks === 0) return { trustPath, check: unknown("No hooks were found in .codex/hooks.json.") };
  if (!trust.projectTrusted || trust.savedHooks < trust.totalHooks) {
    const reasons: string[] = [];
    if (!trust.projectTrusted) {
      reasons.push(trust.hasOwnEntry ? `Codex does not trust ${trust.effectivePath}.` : "Codex does not trust this repository.");
    }
    if (trust.savedHooks < trust.totalHooks) {
      reasons.push(`${trust.totalHooks - trust.savedHooks} of ${trust.totalHooks} hooks are not trusted.`);
    }
    return { trustPath, check: missing(reasons.join(" ")) };
  }
  // Codex saves a hash of each hook's content, which cannot be checked here.
  return {
    trustPath,
    check: item({
      id: "codex-trust-unverified",
      level: "info",
      title: "Codex hook trust is saved, but may be stale",
      detail: `Codex trusts hooks by their content. If .codex/hooks.json changed after the trust was saved, Codex skips the changed hooks and Entire does not record Codex reviewers.${named} If that happens, run codex once in this repo and accept the prompts.`,
      command,
    }),
  };
}

export async function runPreRunChecks(target: CheckTarget, deps: CheckDependencies): Promise<CheckReport> {
  const entireResult = await checkEntire(target, deps);
  const programChecks = await checkPrograms(target, deps);
  if (!entireResult.entire) {
    const codex = await checkCodexTrust(target, deps, undefined);
    return {
      checks: [entireResult.check, ...programChecks, ...(codex.check ? [codex.check] : [])],
      codexTrustPath: codex.trustPath,
    };
  }
  const entire = entireResult.entire;
  const [profileResult, statusChecks] = await Promise.all([
    checkProfile(entire, target, deps),
    checkStatus(entire, target, deps),
  ]);
  const codex = await checkCodexTrust(target, deps, profileResult.profile);
  return {
    checks: [
      entireResult.check,
      ...programChecks,
      ...(profileResult.check ? [profileResult.check] : []),
      ...statusChecks,
      ...(codex.check ? [codex.check] : []),
    ],
    ...(entireResult.version ? { entireVersion: entireResult.version } : {}),
    codexTrustPath: codex.trustPath,
  };
}

export function hasBlocker(checks: readonly CheckResult[]): boolean {
  return checks.some((check) => check.level === "blocker");
}
