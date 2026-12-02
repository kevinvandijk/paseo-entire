import path from "node:path";
import type { CheckResult } from "../../shared/run-state";
import type { RepoSettings } from "../../shared/settings";
import { type CommandRunner, commandFailureReason } from "./command";
import {
  codexHooksNotice,
  discoveredHooksFile,
  isBrokenCodexHooksState,
  isCodexHooksProblem,
  isKnownCodexHooksState,
} from "./codex-hooks";
import { codexConfigPath, codexTrustPath, evaluateCodexTrust } from "./codex-trust";
import {
  type EntireStatus,
  type ReviewProfile,
  isCodexHooksLine,
  mergeStatusWarnings,
  parseEntireStatusJson,
  parseEntireVersion,
  parseProfileList,
  plainStatusWarnings,
} from "./entire-cli";

/**
 * Checks before a review (ids, levels and copy as in the v0.1 UI spec): Entire installed and its
 * version, `entire status` warnings (Codex hooks included), the profile, the configured programs,
 * and Codex hook trust. Only `blocker` items prevent a start.
 */

export interface CheckTarget {
  /** The checkout the review runs in. */
  cwd: string;
  /** The repository's main checkout (settings key), where Codex saves trust. */
  repoKey: string;
  /**
   * The shared git directory. When it is the settings key, the repository has no main checkout (a
   * bare repository), so the key holds no hooks file.
   */
  commonDir?: string;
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

interface StatusReport {
  /** `entire status --json`, when it ran and parsed. */
  status?: EntireStatus;
  /** Entire's plain warning lines, apart from its lines about `codex_hooks`. */
  plainLines: string[];
  /** Entire's plain warning lines about `codex_hooks`. */
  codexLines: string[];
  /** Why `entire status` could not be read in either form. */
  failure?: string;
}

async function readStatus(entire: string, target: CheckTarget, deps: CheckDependencies): Promise<StatusReport> {
  const options = { cwd: target.cwd, env: target.env, timeoutMs: ENTIRE_TIMEOUT_MS };
  const [json, plain] = await Promise.all([
    deps.run([entire, "status", "--json"], options),
    deps.run([entire, "status"], options),
  ]);
  // Entire's own lines are shown verbatim; the JSON adds what they miss (see mergeStatusWarnings).
  const verbatim = plain.exitCode === 0 ? plainStatusWarnings(plain.stdout) : [];
  const status = json.exitCode === 0 ? parseEntireStatusJson(json.stdout) : undefined;
  return {
    ...(status ? { status } : {}),
    plainLines: verbatim.filter((line) => !isCodexHooksLine(line)),
    codexLines: verbatim.filter(isCodexHooksLine),
    ...(plain.exitCode !== 0 && !status ? { failure: commandFailureReason(plain) } : {}),
  };
}

function statusWarning(message: string): CheckResult {
  return item({
    id: "entire-status",
    level: "warning",
    title: message,
    detail: "Reported by entire status. Reviews may still work.",
    command: RUN_COMMAND.exec(message)?.[1],
  });
}

/** What `entire status` reported: its warnings and Codex hook items, or one line for none or a failure. */
function statusChecks(report: StatusReport, codex: CodexReport): CheckResult[] {
  // Outdated Codex hooks are left out when the out-of-date notice covers them, or when this
  // profile has no Codex reviewer, like the other Codex hooks problems.
  const skipCodex = codex.coversOwnOutdatedHooks === true || codex.noCodexReviewers === true;
  const warnings = mergeStatusWarnings(report.plainLines, report.status, { skipOutdatedAgents: skipCodex ? ["codex"] : [] });
  const outdatedCodexSkipped =
    codex.noCodexReviewers === true && mergeStatusWarnings(report.plainLines, report.status).length > warnings.length;
  const checks = [...warnings.map(statusWarning), ...codex.hooks];
  // The trust item then reports what entire status found, so it is not "no warnings".
  if (checks.length > 0 || codex.trustFromStatus) return checks;
  if (codex.codexProblemSkipped || outdatedCodexSkipped) {
    return [
      item({
        id: "entire-status",
        level: "ok",
        title: "entire status reports no warnings for this profile",
        detail: "It reports a problem with Entire's Codex hooks, and this profile has no Codex reviewers.",
      }),
    ];
  }
  if (report.failure !== undefined) {
    return [
      item({
        id: "entire-status",
        level: "warning",
        title: "Could not read entire status",
        detail: `\`entire status\` failed: ${report.failure}`,
      }),
    ];
  }
  return [item({ id: "entire-status", level: "ok", title: "entire status reports no warnings" })];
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

/** Reads each file once, however many checks ask for it. */
function cachedReader(readFile: CheckDependencies["readFile"]): CheckDependencies["readFile"] {
  const reads = new Map<string, Promise<string | null>>();
  return (file) => {
    let read = reads.get(file);
    if (!read) {
      read = readFile(file);
      reads.set(file, read);
    }
    return read;
  };
}

interface CodexReport {
  /** Items for Entire's `codex_hooks` state, shown with the other `entire status` items. */
  hooks: CheckResult[];
  /**
   * Whether the out-of-date notice is about this checkout's own hooks file, which Entire also
   * reports as outdated Codex hooks (`hooks_outdated`): one warning is enough.
   */
  coversOwnOutdatedHooks?: boolean;
  trust?: CheckResult;
  /** Whether `trust` reports approvals `entire status` found missing. */
  trustFromStatus?: boolean;
  /** Whether the profile is known to have no Codex reviewer, so Codex hooks problems are left out. */
  noCodexReviewers?: boolean;
  /** Whether a Codex hooks problem from `entire status` was left out: the profile has no Codex reviewer. */
  codexProblemSkipped?: boolean;
  trustPath: string;
}

/** What the plugin's own reading of the hooks file and the Codex config found. */
type TrustVerdict =
  | { kind: "trusted" }
  /** Nothing to check: no hooks file, and no Codex reviewer known to run. */
  | { kind: "skip" }
  | { kind: "unknown"; reason: string }
  | { kind: "untrusted"; reasons: string[]; hookGap: boolean }
  /** A worktree whose main checkout has no hooks file: Codex runs no project hooks there. */
  | { kind: "no-hooks"; file: string };

/**
 * Codex hooks and their trust, for the hooks file Codex runs: the one `entire status` names, else
 * the main checkout's in a linked worktree, else the checkout's own (a bare repository's worktree
 * included, where the settings key holds no hooks file).
 */
async function checkCodex(
  target: CheckTarget,
  deps: CheckDependencies,
  profile: ReviewProfile | undefined,
  status: StatusReport | undefined,
): Promise<CodexReport> {
  const readFile = cachedReader(deps.readFile);
  const configText = await readFile(codexConfigPath(target.env, target.homeDir));
  const hasMainCheckout = target.commonDir === undefined || path.resolve(target.commonDir) !== path.resolve(target.repoKey);
  const entryPath = codexTrustPath(configText, target.cwd, target.repoKey);
  const hasOwnEntry = path.resolve(entryPath) !== path.resolve(target.repoKey);
  // A bare repository has no main checkout to start Codex in, and Codex runs the worktree's own
  // hooks there, so its trust is saved from the worktree.
  const trustPath = hasMainCheckout ? entryPath : target.cwd;
  const command = codexTrustCommand(trustPath);
  const named = hasOwnEntry ? ` Codex has its own entry for ${entryPath}, which it reads before the repository's.` : "";
  const profileHasCodex = profile?.reviewerAgents.includes("codex") === true;
  // Only relevant when Codex reviewers can run here.
  const codexMayReview = !(profile && profile.reviewerAgents.length > 0 && !profileHasCodex);

  const codexHooks = status?.status?.codex_hooks;
  const state = codexHooks?.state;
  const hooks: CheckResult[] = [];
  const ownFile = path.join(target.cwd, ".codex", "hooks.json");
  const discovered = discoveredHooksFile(codexHooks);
  let coversOwnOutdatedHooks = false;
  if (codexHooks && state && isKnownCodexHooksState(state)) {
    // Entire's own line for a known state is replaced by the plugin's wording.
    const notice = codexMayReview ? await codexHooksNotice(codexHooks, { readFile, trustCommand: command }) : undefined;
    if (notice) hooks.push(item(notice));
    coversOwnOutdatedHooks =
      notice !== undefined &&
      state === "out_of_date" &&
      discovered !== undefined &&
      path.resolve(discovered) === path.resolve(codexHooks.worktree_path ?? ownFile);
  } else if (codexMayReview && status && status.codexLines.length > 0) {
    // Entire marked it as a warning: keep its words.
    hooks.push(...status.codexLines.map(statusWarning));
  } else if (codexHooks && state && codexMayReview) {
    const notice = await codexHooksNotice(codexHooks, { readFile, trustCommand: command });
    if (notice) hooks.push(item(notice));
  }

  const report = (trust?: CheckResult): CodexReport => ({
    hooks,
    trustPath,
    ...(coversOwnOutdatedHooks ? { coversOwnOutdatedHooks } : {}),
    ...(trust ? { trust } : {}),
  });
  if (!codexMayReview) {
    const skipped = (state !== undefined && isCodexHooksProblem(state)) || (status?.codexLines.length ?? 0) > 0;
    return { ...report(), noCodexReviewers: true, ...(skipped ? { codexProblemSkipped: true } : {}) };
  }
  if (state && isBrokenCodexHooksState(state)) return report();

  const isLinkedWorktree = hasMainCheckout && path.resolve(target.cwd) !== path.resolve(target.repoKey);
  // In a linked worktree Codex loads project hooks only from the main checkout's file.
  const hooksFile = discovered ?? (isLinkedWorktree ? path.join(target.repoKey, ".codex", "hooks.json") : ownFile);
  const label = path.resolve(hooksFile) === path.resolve(ownFile) ? ".codex/hooks.json" : hooksFile;
  const verdict = await judgeTrust({
    target,
    configText,
    hooksFile,
    ownFile,
    label,
    profileHasCodex,
    readFile,
    fromEntire: discovered !== undefined,
    state,
  });

  const unknown = (reason: string) =>
    item({
      id: "codex-trust-unknown",
      level: "info",
      title: "Could not check Codex hook trust",
      detail: `${reason} If Codex reviewers are missing from results, run codex once in this repo and accept the prompts.`,
      command,
    });
  const missing = (reasons: string[]) =>
    item({
      id: "codex-trust-missing",
      level: "warning",
      title: "Codex hook trust is not saved",
      detail: `${reasons.join(" ")}${named} Codex reviewers will run, but Entire will not record them. Run codex once in this repo and accept the prompts.`,
      command,
    });

  // Entire found hooks without an approval record in the file Codex runs. That stands whatever the
  // plugin could read or judge itself, so every verdict passes through here.
  if (state === "trust_review_needed") {
    const approvals = (codexHooks?.missing_approvals ?? []).length;
    const count = approvals > 0 ? `${approvals} ${approvals === 1 ? "hook" : "hooks"}` : "some hooks";
    const entireReason = `Entire reports that Codex has no approval saved for ${count} in ${label}.`;
    const reasons =
      verdict.kind === "untrusted" ? (verdict.hookGap ? verdict.reasons : [...verdict.reasons, entireReason]) : [entireReason];
    return { ...report(missing(reasons)), trustFromStatus: true };
  }
  switch (verdict.kind) {
    case "trusted":
    case "skip":
      return report();
    case "unknown":
      return report(unknown(verdict.reason));
    case "untrusted":
      return report(missing(verdict.reasons));
    case "no-hooks":
      return report(
        item({
          id: "codex-hooks-missing",
          level: "warning",
          title: "Codex runs no Entire hooks in this worktree",
          detail: `In a worktree, Codex loads the hooks in ${verdict.file}, and that file does not exist. Codex reviewers will run, but Entire will not record them. Run entire doctor for the fix.`,
          command: "entire doctor",
        }),
      );
  }
}

/** Whether a hooks file has Entire's Codex hooks: a command that runs `entire hooks codex`. */
export function hasEntireCodexHooks(text: string | null): boolean {
  return text !== null && /\bentire hooks codex\b/.test(text);
}

/** The plugin's own trust check of the hooks file Codex runs. */
async function judgeTrust(input: {
  target: CheckTarget;
  configText: string | null;
  hooksFile: string;
  /** This checkout's own `.codex/hooks.json`. */
  ownFile: string;
  label: string;
  /**
   * Whether the profile lists a Codex reviewer. False also when the profile is unknown (command
   * mode, or Entire's list failed); a profile known to have no Codex reviewer never gets here.
   */
  profileHasCodex: boolean;
  readFile: CheckDependencies["readFile"];
  /** Whether `entire status` named the file, so it exists. */
  fromEntire: boolean;
  state: string | undefined;
}): Promise<TrustVerdict> {
  const { target, configText, hooksFile, label } = input;
  const hooksText = await input.readFile(hooksFile);
  if (hooksText === null) {
    if (input.fromEntire) {
      // Entire found Codex hooks here, so this matters whatever the profile. The comparison notice
      // already says when the worktree_path_not_discovered file cannot be read.
      return input.state === "worktree_path_not_discovered" ? { kind: "skip" } : { kind: "unknown", reason: `Entire Reviews could not read ${hooksFile}.` };
    }
    if (path.resolve(hooksFile) !== path.resolve(input.ownFile)) {
      // A linked worktree: Codex runs the main checkout's file, which is missing. That matters when
      // Codex reviewers may run: the profile lists one, or the worktree's own file has Entire's
      // hooks (an unknown profile is not taken as "no Codex reviewers").
      const relevant = input.profileHasCodex || hasEntireCodexHooks(await input.readFile(input.ownFile));
      return relevant ? { kind: "no-hooks", file: hooksFile } : { kind: "skip" };
    }
    if (!input.profileHasCodex) return { kind: "skip" };
    return {
      kind: "untrusted",
      reasons: ["This checkout has no .codex/hooks.json, so Entire's Codex hooks are not installed here."],
      hookGap: false,
    };
  }
  let hooksJson: unknown;
  try {
    hooksJson = JSON.parse(hooksText);
  } catch {
    return { kind: "unknown", reason: `${label} is not valid JSON.` };
  }
  if (configText === null) return { kind: "untrusted", reasons: ["Codex has no config file yet."], hookGap: false };
  const trust = evaluateCodexTrust({ configText, hooksJson, checkout: target.cwd, mainCheckout: target.repoKey, hooksFile });
  if (trust.totalHooks === 0) return { kind: "unknown", reason: `No hooks were found in ${label}.` };
  const reasons: string[] = [];
  if (!trust.projectTrusted) {
    reasons.push(trust.hasOwnEntry ? `Codex does not trust ${trust.effectivePath}.` : "Codex does not trust this repository.");
  }
  const hookGap = trust.savedHooks < trust.totalHooks;
  if (hookGap) reasons.push(`${trust.totalHooks - trust.savedHooks} of ${trust.totalHooks} hooks are not trusted.`);
  // Codex saves a hash of each hook's content, which neither the plugin nor Entire can check, so
  // complete records are not reported.
  return reasons.length > 0 ? { kind: "untrusted", reasons, hookGap } : { kind: "trusted" };
}

export async function runPreRunChecks(target: CheckTarget, deps: CheckDependencies): Promise<CheckReport> {
  const entireResult = await checkEntire(target, deps);
  const programChecks = await checkPrograms(target, deps);
  if (!entireResult.entire) {
    const codex = await checkCodex(target, deps, undefined, undefined);
    return {
      checks: [entireResult.check, ...programChecks, ...(codex.trust ? [codex.trust] : [])],
      codexTrustPath: codex.trustPath,
    };
  }
  const entire = entireResult.entire;
  const [profileResult, status] = await Promise.all([checkProfile(entire, target, deps), readStatus(entire, target, deps)]);
  const codex = await checkCodex(target, deps, profileResult.profile, status);
  return {
    checks: [
      entireResult.check,
      ...programChecks,
      ...(profileResult.check ? [profileResult.check] : []),
      ...statusChecks(status, codex),
      ...(codex.trust ? [codex.trust] : []),
    ],
    ...(entireResult.version ? { entireVersion: entireResult.version } : {}),
    codexTrustPath: codex.trustPath,
  };
}

export function hasBlocker(checks: readonly CheckResult[]): boolean {
  return checks.some((check) => check.level === "blocker");
}
