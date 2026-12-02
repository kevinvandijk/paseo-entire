import { randomUUID } from "node:crypto";
import path from "node:path";
import { formatCommandLine } from "../../shared/command-line";
import { type RepoLocation, type RpcFailure, type RunDetail, rpcFailure } from "../../shared/rpc";
import type { CheckResult, GateState, RunState } from "../../shared/run-state";
import { isTerminalPhase } from "../../shared/run-state";
import { type EntireSettings, type RepoSettings, baseReviewArgv, repoSettingsFor } from "../../shared/settings";
import { RepoResolveError } from "../git";
import {
  type ActivityTracker,
  type ActivityTrackerFactory,
  type ReviewerProcessInfo,
  applyActivityResult,
  noActivityTracker,
} from "./activity-port";
import { type CheckoutChange, type CheckoutState, compareCheckouts } from "./checkout";
import { type CheckDependencies, type CheckReport, hasBlocker, runPreRunChecks } from "./checks";
import type { CommandRunner } from "./command";
import {
  type FileReader,
  SessionStateCache,
  findRunManifest,
  isLiveReviewSession,
  readManifests,
  sameOwnerProcess,
} from "./entire-files";
import { reviewEnvironment } from "./environment";
import { GateStatusCache, runStatusCommand } from "./gate";
import { type ExitInfo, type LaunchedReview, type Launcher, type Signaller, stopProcessTree } from "./launcher";
import { ReviewOutputParser } from "./output";
import type { ProcessCwdReader } from "./process-cwd";
import {
  type ProcessIdentity,
  type ProcessInfo,
  type ProcessStartReader,
  ProcessTree,
  commandWords,
  inspectReviewTree,
  isEntireReviewRun,
} from "./processes";
import {
  applyManifest,
  applyObservedProcesses,
  applyOutput,
  markJudgeEnded,
  markReviewersFinished,
  nextPhase,
  postRunProblems,
} from "./run-model";
import { RunStore } from "./run-store";

export type SettingsRead = { ok: true; settings: EntireSettings } | { ok: false; error: string };

export interface EngineDependencies {
  now(): Date;
  newRunId(): string;
  /** The daemon's environment; review commands get a scrubbed copy. */
  baseEnv: NodeJS.ProcessEnv;
  homeDir: string;
  run: CommandRunner;
  launch: Launcher;
  listProcesses(): Promise<ProcessInfo[]>;
  /** One process's start time right now; checked right before signalling it. */
  processStart: ProcessStartReader;
  readProcessCwds: ProcessCwdReader;
  workspaceDirectory(workspaceId: string): Promise<string | null>;
  resolveRepo(cwd: string): Promise<RepoLocation>;
  readSettings(): Promise<SettingsRead>;
  files: FileReader;
  readFile: CheckDependencies["readFile"];
  resolveExecutable: CheckDependencies["resolveExecutable"];
  markerExists(gitDir: string, markerFile: string): Promise<boolean>;
  /** Bounded in time and bytes; `signal` ends it early. */
  snapshotCheckout(cwd: string, signal?: AbortSignal): Promise<CheckoutState>;
  signal: Signaller;
  sleep(ms: number): Promise<void>;
  createActivityTracker?: ActivityTrackerFactory;
  /** Interval of the observation loop; 0 disables the timer (tests call `tick()`). */
  pollIntervalMs?: number;
  stopGraceMs?: number;
  stopPollMs?: number;
  /** Minimum time between scans for reviews started outside the plugin, per workspace. */
  detectionIntervalMs?: number;
}

interface WorkspaceContext {
  workspaceId: string;
  /** The checkout commands run in (the workspace's git toplevel). */
  cwd: string;
  repo: RepoLocation;
  settings: RepoSettings | undefined;
  env: NodeJS.ProcessEnv;
}

interface RunRecord {
  state: RunState;
  context: WorkspaceContext;
  launched?: LaunchedReview;
  /** Epoch ms right before the launch (plugin runs) or the outside process's start time. */
  launchedAtMs?: number;
  rootPid?: number;
  /** The root's start time, once seen, so a reused pid is not mistaken for it. */
  rootStartedAtMs?: number;
  parser?: ReviewOutputParser;
  exit?: ExitInfo;
  exitedAtMs?: number;
  stopRequested: boolean;
  /** Reviewers still running or starting when Stop was requested: Stop ends them. */
  runningAtStop?: ReadonlySet<string>;
  /**
   * Set when Stop came after Entire produced its result: what it ended. The run still ends as
   * done.
   */
  stoppedWhileFinishing?: FinishingStep | "command";
  /** The step after the command exited that is running now, so Stop can name what it ends. */
  finishingStep?: FinishingStep;
  /** Ends the status command when the run is stopped while finishing. */
  abort: AbortController;
  /** Ending the process tree; the run stays stopping until it completes. */
  termination?: Promise<void>;
  /** Settles when a termination has finished (whether or not it ended everything). */
  terminationDone: { promise: Promise<void>; resolve: () => void };
  /** Set when the shutdown could not be confirmed: processes may still run. */
  shutdownProblem?: string;
  /** The root did not exit after Stop's escalation ended; the run was finalized without its exit. */
  rootSurvived?: boolean;
  finalizing: boolean;
  sawEntire: boolean;
  /**
   * Start of the `entire review` process observed in this run: the launch time for a profile run
   * (the plugin started Entire itself), otherwise its `ps` start time. Without it no manifest can
   * belong to the run.
   */
  entireStartedAtMs?: number;
  checkoutBefore?: CheckoutState;
  /** Every process seen in the run's tree (pid to start time), for stopping it later. */
  identities: Map<number, number>;
  tracker?: ActivityTracker;
  trackerBusy: boolean;
  /** Each reviewer's process tree, by reviewer key, from the latest observation. */
  reviewerPids: Map<string, number[]>;
  /** Session ids that came from the activity tracker (not from Entire's records), by reviewer key. */
  trackerSessionIds: Map<string, string>;
  outputQueue: Promise<void>;
  reviewerOutputs: Map<string, string>;
  changedPaths: string[];
  /** Where a `cd '…' && codex` command should point, from the checks. */
  codexTrustPath?: string;
}

/** Steps after the review command exited: Entire's records, the status command, the checkout comparison. */
type FinishingStep = "records" | "status-command" | "checkout";

const FINISHING_STEP_NAMES: Record<FinishingStep, { ending: string; stopped: string }> = {
  records: { ending: "Ending the final checks", stopped: "The final checks were" },
  "status-command": { ending: "Ending the status command", stopped: "The status command was" },
  checkout: { ending: "Ending the checkout comparison", stopped: "The checkout comparison was" },
};

type ContextResult = { ok: true; context: WorkspaceContext } | { ok: false; failure: RpcFailure };

const LOCATION_CACHE_MS = 30_000;
const CHECKS_CACHE_MS = 60_000;
/** Discovery data shared by every workspace query within this window. */
const DISCOVERY_SNAPSHOT_MS = 1_000;
const CHECKOUT_CACHE_MS = 30_000;

function snapshot(state: RunState): RunState {
  return structuredClone(state);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function within(directory: string, candidate: string): boolean {
  const relative = path.relative(directory, candidate);
  if (relative === "") return true;
  // A `..` component leaves the directory; a name such as `..drafts` does not.
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function notConfigured(context: WorkspaceContext): RpcFailure {
  return rpcFailure("repo_not_configured", `${context.repo.key} has no review settings yet. Add it in the plugin settings.`);
}

export class ReviewEngine {
  private readonly store = new RunStore<RunRecord>();
  private readonly gateCache: GateStatusCache;
  private readonly createTracker: ActivityTrackerFactory;
  private readonly sessions: SessionStateCache;
  private readonly locations = new Map<string, { atMs: number; repo: RepoLocation }>();
  private readonly checksCache = new Map<string, { atMs: number; signature: string; report: CheckReport; checkedAt: string }>();
  private readonly lastDetection = new Map<string, number>();
  private discovery?: { atMs: number; snapshot: Promise<{ tree: ProcessTree; cwds: Map<number, string | null> }> };
  private readonly checkoutOfCwd = new Map<string, { atMs: number; toplevel: string | null }>();
  /**
   * Roots that survived Stop's escalation. The engine still holds each as an unreaped child, so
   * `hasExited()` tells exactly when that process (not a later one with its pid) is gone. Until
   * then its checkout stays taken, whatever phase the run shows.
   */
  private readonly survivingRoots: { cwd: string; launched: LaunchedReview }[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private ticking = false;
  private disposed = false;

  constructor(private readonly deps: EngineDependencies) {
    this.gateCache = new GateStatusCache(deps.run, deps.now);
    this.createTracker = deps.createActivityTracker ?? noActivityTracker;
    this.sessions = new SessionStateCache(deps.files);
  }

  // ---------------------------------------------------------------- RPC entry points

  async start(input: {
    workspaceId: string;
    startingAgentId?: string;
    extraPrompt?: string;
  }): Promise<{ ok: true; run: RunState } | RpcFailure> {
    const resolved = await this.resolveContext(input.workspaceId);
    if (!resolved.ok) return resolved.failure;
    const { context } = resolved;
    const repo = context.settings;
    if (!repo) return notConfigured(context);
    const extraPrompt = input.extraPrompt?.trim() || undefined;
    if (extraPrompt && repo.mode === "command") {
      return rpcFailure(
        "invalid_input",
        "An extra prompt only works with an Entire profile. This repository runs a custom command.",
      );
    }

    await this.detectExternal(context, true).catch((error) =>
      console.error("Looking for reviews started outside Paseo failed", error),
    );
    if (this.hasSurvivingRoot(context.cwd)) {
      return rpcFailure(
        "run_active",
        "A process from an earlier review in this checkout did not stop and is still running. End it before starting a new review.",
      );
    }
    // Another workspace on the same checkout counts too: two reviews must not share a checkout.
    const active =
      this.store.activeFor(input.workspaceId)[0] ??
      this.store.active().find((record) => record.state.cwd === context.cwd);
    if (active) {
      return rpcFailure(
        "run_active",
        active.state.origin === "external"
          ? "A review started outside Paseo is already running in this workspace."
          : "A review is already running in this workspace.",
      );
    }

    const argv = baseReviewArgv(repo);
    if (repo.mode === "profile" && extraPrompt) argv.push("--prompt", extraPrompt);
    const now = this.deps.now().toISOString();
    const record = this.newRecord(context, {
      id: this.deps.newRunId(),
      workspaceId: input.workspaceId,
      repoKey: context.repo.key,
      cwd: context.cwd,
      command: argv,
      origin: "plugin",
      phase: "checking",
      subStep: "Checking setup",
      createdAt: now,
      updatedAt: now,
      ...(input.startingAgentId ? { startingAgentId: input.startingAgentId } : {}),
      ...(extraPrompt ? { extraPrompt } : {}),
      checks: [],
      reviewers: [],
      stderrNotes: [],
      problems: [],
    });
    record.parser = new ReviewOutputParser();
    this.store.add(record);
    void this.execute(record);
    return { ok: true, run: snapshot(record.state) };
  }

  /**
   * Stops a run the plugin started. While reviewing or judging that ends the review (the run ends
   * stopped). While finishing, Entire's result already exists: it ends whatever still runs (the
   * command, or the status command) and the run ends done with `stopped-while-finishing`. The
   * run stays stopping until every process of its tree is gone (or the SIGKILL escalation ended).
   */
  async stop(runId: string): Promise<{ ok: true; run: RunState } | RpcFailure> {
    const record = this.store.get(runId);
    if (!record) return rpcFailure("run_not_found", `Run ${runId} was not found.`);
    const { state } = record;
    if (state.origin === "external") {
      return rpcFailure("not_supported", "Reviews started outside Paseo cannot be stopped from here. Stop it where it was started.");
    }
    if (isTerminalPhase(state.phase) || record.stopRequested) return { ok: true, run: snapshot(state) };

    record.stopRequested = true;
    state.stopRequested = true;
    record.runningAtStop = new Set(
      state.reviewers.filter((reviewer) => reviewer.status === "running" || reviewer.status === "pending").map((reviewer) => reviewer.key),
    );
    const command = formatCommandLine(state.command);
    const rootRunning = record.launched !== undefined && !record.launched.hasExited();
    // Entire's result already exists when the run is finishing, or when its completion was parsed
    // before the phase caught up.
    if (state.phase === "finishing" || record.parser?.complete === true) {
      const step = record.finishingStep ?? "status-command";
      record.stoppedWhileFinishing = rootRunning ? "command" : step;
      state.subStep = rootRunning ? `Ending ${command}` : FINISHING_STEP_NAMES[step].ending;
    } else if (state.phase === "checking") {
      state.subStep = "Stopping before the review starts";
    } else {
      state.subStep =
        record.context.settings?.mode === "command" ? `Ending ${command}` : "Ending the reviewers and the judge";
    }
    state.phase = "stopping";
    this.touch(record);
    record.abort.abort();
    if (record.launched) void this.terminate(record);
    return { ok: true, run: snapshot(state) };
  }

  async listRuns(workspaceId: string): Promise<{ ok: true; runs: RunState[] } | RpcFailure> {
    const resolved = await this.resolveContext(workspaceId);
    if (resolved.ok) {
      await this.detectExternal(resolved.context, false).catch((error) =>
        console.error("Looking for reviews started outside Paseo failed", error),
      );
    } else if (this.store.list(workspaceId).length === 0) {
      return resolved.failure;
    }
    return { ok: true, runs: this.store.list(workspaceId).map((record) => snapshot(record.state)) };
  }

  getRun(runId: string): { ok: true; run: RunState } | RpcFailure {
    const record = this.store.get(runId);
    if (!record) return rpcFailure("run_not_found", `Run ${runId} was not found.`);
    return { ok: true, run: snapshot(record.state) };
  }

  getRunDetail(runId: string): { ok: true; detail: RunDetail } | RpcFailure {
    const record = this.store.get(runId);
    if (!record) return rpcFailure("run_not_found", `Run ${runId} was not found.`);
    const judgeText = record.parser?.judgeSummary ?? record.state.judgeSummary;
    return {
      ok: true,
      detail: {
        reviewerOutputs: Object.fromEntries(record.reviewerOutputs),
        ...(judgeText ? { judgeText } : {}),
        ...(record.state.outputTail ? { outputTail: record.state.outputTail } : {}),
        changedPaths: [...record.changedPaths],
      },
    };
  }

  async runChecks(
    workspaceId: string,
    refresh = false,
  ): Promise<{ ok: true; checks: CheckResult[]; entireVersion?: string; checkedAt: string } | RpcFailure> {
    const resolved = await this.resolveContext(workspaceId);
    if (!resolved.ok) return resolved.failure;
    const { context } = resolved;
    if (!context.settings) return notConfigured(context);
    const signature = JSON.stringify([context.cwd, context.settings]);
    const cached = this.checksCache.get(workspaceId);
    if (!refresh && cached && cached.signature === signature && this.deps.now().getTime() - cached.atMs < CHECKS_CACHE_MS) {
      return { ok: true, checks: cached.report.checks, ...this.versionOf(cached.report), checkedAt: cached.checkedAt };
    }
    const report = await this.checksFor(context, context.settings);
    const checkedAt = this.deps.now().toISOString();
    return { ok: true, checks: report.checks, ...this.versionOf(report), checkedAt };
  }

  async gateStatus(workspaceId: string, refresh: boolean): Promise<{ ok: true; gate: GateState | null } | RpcFailure> {
    const resolved = await this.resolveContext(workspaceId);
    if (!resolved.ok) return resolved.failure;
    const { context } = resolved;
    const repo = context.settings;
    if (!repo?.statusCommand) return { ok: true, gate: null };
    const { gate } = await this.gateCache.get(context.cwd, repo.statusCommand, { cwd: context.cwd, env: context.env, refresh });
    const roundRunning = repo.markerFile ? await this.deps.markerExists(context.repo.gitDir, repo.markerFile) : undefined;
    return { ok: true, gate: { ...gate, ...(roundRunning === undefined ? {} : { roundRunning }) } };
  }

  /** Stops observing. Running reviews keep running; after a reload they show up as outside runs. */
  dispose(): void {
    this.disposed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    for (const record of this.store.active()) record.tracker?.close();
  }

  // ---------------------------------------------------------------- context and checks

  private async resolveContext(workspaceId: string): Promise<ContextResult> {
    const nowMs = this.deps.now().getTime();
    let location = this.locations.get(workspaceId);
    if (!location || nowMs - location.atMs > LOCATION_CACHE_MS) {
      let directory: string | null;
      try {
        directory = await this.deps.workspaceDirectory(workspaceId);
      } catch (error) {
        return { ok: false, failure: rpcFailure("workspace_not_found", `Could not look up the workspace: ${describe(error)}`) };
      }
      if (directory === null) {
        return { ok: false, failure: rpcFailure("workspace_not_found", `Workspace ${workspaceId} was not found.`) };
      }
      try {
        location = { atMs: nowMs, repo: await this.deps.resolveRepo(directory) };
      } catch (error) {
        if (error instanceof RepoResolveError) return { ok: false, failure: rpcFailure(error.code, error.message) };
        return { ok: false, failure: rpcFailure("internal", describe(error)) };
      }
      this.locations.set(workspaceId, location);
    }
    const settings = await this.deps.readSettings();
    if (!settings.ok) {
      return { ok: false, failure: rpcFailure("invalid_settings", `The plugin settings are invalid: ${settings.error}`) };
    }
    const repoSettings = repoSettingsFor(settings.settings, location.repo.key);
    return {
      ok: true,
      context: {
        workspaceId,
        cwd: location.repo.toplevel,
        repo: location.repo,
        settings: repoSettings,
        env: reviewEnvironment(this.deps.baseEnv, repoSettings?.extraPath ?? []),
      },
    };
  }

  private async checksFor(context: WorkspaceContext, settings: RepoSettings): Promise<CheckReport> {
    const report = await runPreRunChecks(
      {
        cwd: context.cwd,
        repoKey: context.repo.key,
        commonDir: context.repo.commonDir,
        repo: settings,
        env: context.env,
        homeDir: this.deps.homeDir,
      },
      { run: this.deps.run, readFile: this.deps.readFile, resolveExecutable: this.deps.resolveExecutable },
    );
    this.checksCache.set(context.workspaceId, {
      atMs: this.deps.now().getTime(),
      signature: JSON.stringify([context.cwd, settings]),
      report,
      checkedAt: this.deps.now().toISOString(),
    });
    return report;
  }

  private versionOf(report: CheckReport): { entireVersion?: string } {
    return report.entireVersion ? { entireVersion: report.entireVersion } : {};
  }

  // ---------------------------------------------------------------- plugin runs

  private newRecord(context: WorkspaceContext, state: RunState): RunRecord {
    return {
      state,
      context,
      stopRequested: false,
      abort: new AbortController(),
      terminationDone: deferred(),
      finalizing: false,
      sawEntire: false,
      identities: new Map(),
      trackerBusy: false,
      reviewerPids: new Map(),
      trackerSessionIds: new Map(),
      outputQueue: Promise.resolve(),
      reviewerOutputs: new Map(),
      changedPaths: [],
      codexTrustPath: this.checksCache.get(context.workspaceId)?.report.codexTrustPath,
    };
  }

  private async execute(record: RunRecord): Promise<void> {
    const { state, context } = record;
    const repo = context.settings as RepoSettings;
    try {
      const report = await this.checksFor(context, repo);
      state.checks = report.checks;
      record.codexTrustPath = report.codexTrustPath;
      this.touch(record);
      if (record.stopRequested) return this.finish(record, "stopped");
      const blocker = state.checks.find((check) => check.level === "blocker");
      if (blocker && hasBlocker(state.checks)) {
        state.failure = `The review did not start: ${blocker.title}.`;
        return this.finish(record, "failed");
      }
      // Stop during the checks ends this snapshot early.
      record.checkoutBefore = await this.deps.snapshotCheckout(context.cwd, record.abort.signal);
      if (record.stopRequested) return this.finish(record, "stopped");

      state.phase = "starting";
      state.subStep = repo.mode === "profile" ? "Waiting for Entire to start the reviewers" : `Running ${formatCommandLine(state.command)}`;
      record.launchedAtMs = this.deps.now().getTime();
      state.startedAt = new Date(record.launchedAtMs).toISOString();
      this.touch(record);
      const launched = await this.deps.launch({ argv: state.command, cwd: context.cwd, env: context.env });
      record.launched = launched;
      // In profile mode the launched process is Entire itself.
      if (repo.mode === "profile") {
        record.sawEntire = true;
        record.entireStartedAtMs = record.launchedAtMs;
      }
      if (launched.pid !== undefined) {
        record.rootPid = launched.pid;
        state.pid = launched.pid;
      }
      if (record.stopRequested) void this.terminate(record);
      this.schedulePoll();
      record.exit = await this.exitOrAbandon(record, launched);
      record.exitedAtMs = this.deps.now().getTime();
      await this.completePluginRun(record);
    } catch (error) {
      console.error("A review run failed", error);
      state.failure = `The review failed: ${describe(error)}`;
      if (record.termination) await record.termination;
      this.finish(record, record.stopRequested ? "stopped" : "failed");
    }
  }

  /**
   * Waits for the review command to exit. When Stop's escalation has ended and the root still
   * has not exited (it survived SIGKILL), the run is finalized anyway with what is known, so it
   * cannot stay stopping forever; the survivor is reported, and as a live `entire review` in the
   * checkout it still blocks a new Start through outside-run detection.
   */
  private async exitOrAbandon(record: RunRecord, launched: LaunchedReview): Promise<ExitInfo> {
    const outcome = await Promise.race([
      launched.exited.then((exit) => ({ exit })),
      record.terminationDone.promise.then(() => ({ terminated: true as const })),
    ]);
    if ("exit" in outcome) return outcome.exit;
    if (!launched.hasExited()) {
      record.rootSurvived = true;
      return { exitCode: null, signal: null };
    }
    return launched.exited;
  }

  private async readOutput(record: RunRecord, final: boolean): Promise<void> {
    const { launched, parser } = record;
    if (!launched || !parser) return;
    const next = record.outputQueue.then(async () => {
      const lines = await launched.readOutput(final);
      for (const line of lines.stdout) parser.stdout(line);
      for (const line of lines.stderr) parser.stderr(line);
      for (const [key, output] of applyOutput(record.state, parser, this.deps.now().toISOString())) {
        record.reviewerOutputs.set(key, output);
      }
    });
    record.outputQueue = next.catch(() => {});
    await next;
  }

  private async completePluginRun(record: RunRecord): Promise<void> {
    record.finalizing = true;
    const { state, context } = record;
    const exit = record.exit as ExitInfo;
    const command = formatCommandLine(state.command);
    await this.readOutput(record, true).catch((error) => console.error("Reading review output failed", error));
    if (state.phase !== "stopping") state.phase = "finishing";
    state.exitCode = exit.exitCode;
    if (exit.signal) state.signal = exit.signal;
    if (state.phase === "finishing") state.subStep = "Checking Entire's records";
    // The review command has exited, and Entire and its judge with it. Polling may not have seen
    // the judge end (it can exit within a poll of Entire), so it ends now, not after the status
    // command and the checkout comparison: its line says "finished" while those run. After a Stop
    // the root can exit before the judge, which the termination may still be ending: the judge
    // then ends below, once the termination is done.
    if (!record.stopRequested) markJudgeEnded(state, this.deps.now().toISOString());
    this.touch(record);

    const manifestExpected = record.sawEntire;
    record.finishingStep = "records";
    const manifestFound = exit.startError ? false : await this.applyRunManifest(record).catch(() => false);
    const parser = record.parser;
    const hasResult = Boolean(parser?.counts || parser?.complete) || manifestFound;

    // The status command runs once after every run, unless the user stopped the run.
    let statusStopped = false;
    if (!exit.startError && !record.stopRequested && context.settings?.statusCommand) {
      record.finishingStep = "status-command";
      state.subStep = `Running ${formatCommandLine(context.settings.statusCommand)}`;
      this.touch(record);
      statusStopped = await this.refreshGate(record);
    }

    let checkoutChange: CheckoutChange | null = null;
    if (record.checkoutBefore && !exit.startError) {
      record.finishingStep = "checkout";
      if (state.phase === "finishing") {
        state.subStep = "Comparing the checkout";
        this.touch(record);
      }
      // Stop ends the comparison at once; the result then says the checkout could not be compared.
      const after = await this.deps.snapshotCheckout(context.cwd, record.abort.signal).catch(() => undefined);
      checkoutChange = after
        ? compareCheckouts(record.checkoutBefore, after)
        : { changedPaths: [], incomplete: true };
    }
    if (checkoutChange) record.changedPaths = checkoutChange.changedPaths;
    if (statusStopped) record.stoppedWhileFinishing ??= "status-command";
    const stoppedWhileFinishing = record.stoppedWhileFinishing;

    // A stopped run stays stopping until its whole process tree is gone.
    if (record.stopRequested) await this.terminate(record);
    markReviewersFinished(state, this.deps.now().toISOString(), {
      stopped: record.stopRequested === true,
      ...(record.runningAtStop ? { runningAtStop: record.runningAtStop } : {}),
    });

    if (!exit.startError) {
      // A run the user stopped has no result to compare with Entire's records.
      const userStopped = record.stopRequested && !stoppedWhileFinishing;
      state.problems.push(
        ...postRunProblems({
          state,
          manifestExpected: manifestExpected && !userStopped,
          manifestFound: manifestFound && !userStopped,
          checkoutChange,
          codexTrustPath: record.codexTrustPath,
        }),
      );
    }
    this.reportShutdown(record);

    if (record.stopRequested && !stoppedWhileFinishing) {
      this.finish(record, "stopped");
    } else if (exit.startError) {
      state.failure = `Could not start ${state.command[0]}: ${exit.startError}`;
      this.finish(record, "failed");
    } else if (hasResult) {
      const ended = exit.exitCode !== 0 || exit.signal !== null;
      if (stoppedWhileFinishing) {
        state.problems.push({
          code: "stopped-while-finishing",
          severity: "warning",
          title: "Stopped while finishing",
          detail:
            stoppedWhileFinishing === "command"
              ? `${command} was stopped before it finished. Entire's results are shown; the gate status may be out of date.`
              : `${FINISHING_STEP_NAMES[stoppedWhileFinishing].stopped} stopped before finishing. Entire's results are shown${stoppedWhileFinishing === "status-command" ? "; the gate status may be out of date" : ""}.`,
        });
      } else if (ended) {
        state.problems.push({
          code: "command-exit",
          severity: "warning",
          title: exit.signal ? `${command} ended by ${exit.signal}` : `${command} exited with code ${exit.exitCode}`,
          detail: "The review finished, so its results are shown. Your command decides what the exit code means; the gate status may explain it.",
        });
      }
      if (!state.verdict) {
        state.problems.push({
          code: "no-verdict",
          severity: "warning",
          title: "Entire did not print a verdict",
          detail: "The judge may have failed. The reviewers' results are shown below.",
        });
      }
      this.finish(record, "done");
    } else {
      state.failure = exit.signal
        ? `${command} ended by ${exit.signal} before Entire produced a result.`
        : exit.exitCode !== 0
          ? `${command} exited with code ${exit.exitCode} before Entire produced a result.`
          : `${command} ended before Entire produced a result.`;
      this.finish(record, "failed");
    }
    // A surviving root still writes its output files; leave them for the sweep, and keep the
    // checkout taken until it is gone.
    if (record.rootSurvived && record.launched) {
      this.survivingRoots.push({ cwd: context.cwd, launched: record.launched });
    } else {
      await record.launched?.dispose().catch(() => {});
    }
  }

  private hasSurvivingRoot(cwd: string): boolean {
    for (let index = this.survivingRoots.length - 1; index >= 0; index -= 1) {
      if ((this.survivingRoots[index] as { launched: LaunchedReview }).launched.hasExited()) {
        this.survivingRoots.splice(index, 1);
      }
    }
    return this.survivingRoots.some((entry) => entry.cwd === cwd);
  }

  private reportShutdown(record: RunRecord): void {
    if (!record.shutdownProblem) return;
    record.state.problems.push({
      code: "incomplete-shutdown",
      severity: "error",
      title: "The review's processes may still be running",
      detail: record.shutdownProblem,
    });
  }

  /**
   * Session ids Entire tracks for this run's reviewers, from its session state for their
   * processes. Sessions linked another way (for example an unrecorded Codex reviewer's) are left
   * out: Entire's manifest would not list them.
   */
  private async runSessionIds(record: RunRecord): Promise<Set<string>> {
    const ids = new Set<string>();
    const reviewerPids = new Set([...record.reviewerPids.values()].flat());
    if (reviewerPids.size === 0) return ids;
    for (const session of await this.sessions.read(record.context.repo.commonDir)) {
      if (session.kind !== "agent_review" || session.ownerPid === undefined || !reviewerPids.has(session.ownerPid)) continue;
      if (session.worktreePath && path.resolve(session.worktreePath) !== path.resolve(record.context.cwd)) continue;
      // The owner must be the process this run saw with that pid, not an earlier one.
      const seenStart = record.identities.get(session.ownerPid);
      if (seenStart === undefined || !sameOwnerProcess(session.ownerStartedAtMs, seenStart)) continue;
      ids.add(session.sessionId);
    }
    return ids;
  }

  private async applyRunManifest(record: RunRecord): Promise<boolean> {
    const { state, context } = record;
    // No `entire review` process observed in this run: no manifest can be its result.
    if (record.entireStartedAtMs === undefined) return false;
    // `ps` start times are whole seconds; the plugin's own launch time is exact and earlier than
    // anything Entire writes for this run.
    const entireStartedAtMs =
      state.origin === "plugin" && record.launchedAtMs !== undefined
        ? Math.max(record.launchedAtMs, record.entireStartedAtMs)
        : record.entireStartedAtMs;
    const manifests = await readManifests(context.repo.commonDir, { sinceMs: entireStartedAtMs - 2_000, files: this.deps.files });
    const manifest = findRunManifest(manifests, {
      worktreePath: context.cwd,
      entireStartedAtMs,
      endedAtMs: record.exitedAtMs ?? this.deps.now().getTime(),
      findingsHandle: state.findingsHandle,
      sessionIds: await this.runSessionIds(record).catch(() => new Set<string>()),
    });
    if (!manifest) return false;
    for (const [key, output] of applyManifest(state, manifest, this.deps.now().toISOString())) {
      // Entire's printed section holds every message; the manifest only the final one.
      if (!record.reviewerOutputs.has(key)) record.reviewerOutputs.set(key, output);
    }
    // Entire's records own these reviewers' session ids from now on, even where the tracker
    // set the same id first.
    for (const reviewer of state.reviewers) {
      if (reviewer.inManifest && reviewer.sessionId !== undefined) record.trackerSessionIds.delete(reviewer.key);
    }
    return true;
  }

  /** Runs the status command for a finished run. Returns true when Stop ended it. */
  private async refreshGate(record: RunRecord): Promise<boolean> {
    const { state, context } = record;
    const repo = context.settings;
    if (!repo?.statusCommand) return false;
    // Runs privately: Stop may cancel it, and a cancelled result must never reach another caller.
    const result = await runStatusCommand(this.deps.run, repo.statusCommand, {
      cwd: context.cwd,
      env: context.env,
      now: this.deps.now,
      signal: record.abort.signal,
    });
    if (result.aborted) return true;
    this.gateCache.store(context.cwd, repo.statusCommand, { env: context.env }, result);
    state.gate = { ...state.gate, ...result.gate };
    return false;
  }

  /** Ends the run's process tree, once; later calls wait for the same termination. */
  private terminate(record: RunRecord): Promise<void> {
    const rootPid = record.rootPid;
    record.termination ??= stopProcessTree({
      rootPid,
      ownsRoot: () => record.launched !== undefined && rootPid !== undefined && !record.launched.hasExited(),
      known: () => [...record.identities].map(([pid, startedAtMs]) => ({ pid, startedAtMs })),
      listProcesses: () => this.deps.listProcesses(),
      rootStartedAtMs: record.rootStartedAtMs,
      processStart: this.deps.processStart,
      signal: this.deps.signal,
      graceMs: this.deps.stopGraceMs ?? 5_000,
      pollMs: this.deps.stopPollMs ?? 250,
      sleep: this.deps.sleep,
    })
      .then(({ survivors, unconfirmed, discoveryFailed }) => {
        const parts: string[] = [];
        if (survivors.length > 0) parts.push(`Still running after SIGKILL: ${survivors.join(", ")}.`);
        if (unconfirmed.length > 0) parts.push(`Could not check whether these ended: ${unconfirmed.join(", ")}.`);
        if (discoveryFailed) {
          parts.push("Could not list the review's processes, so processes it started in their own group may still run.");
        }
        if (parts.length > 0) record.shutdownProblem = parts.join(" ");
      })
      .catch((error) => {
        console.error("Stopping a review failed", error);
        record.shutdownProblem = `Stopping the review failed: ${describe(error)}`;
      })
      .finally(() => record.terminationDone.resolve());
    return record.termination;
  }

  private finish(record: RunRecord, phase: "done" | "failed" | "stopped"): void {
    const now = this.deps.now().toISOString();
    record.state.phase = phase;
    record.state.endedAt ??= now;
    delete record.state.subStep;
    record.finalizing = true;
    record.tracker?.close();
    record.tracker = undefined;
    this.touch(record);
  }

  private touch(record: RunRecord): void {
    record.state.updatedAt = this.deps.now().toISOString();
  }

  // ---------------------------------------------------------------- observation loop

  private schedulePoll(): void {
    const interval = this.deps.pollIntervalMs ?? 1_000;
    if (this.disposed || interval <= 0 || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().finally(() => {
        if (this.store.active().length > 0) this.schedulePoll();
      });
    }, interval);
  }

  /** One observation pass over every active run. */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const active = this.store.active().filter((record) => !record.finalizing);
      if (active.length === 0) return;
      let tree: ProcessTree | undefined;
      try {
        tree = new ProcessTree(await this.deps.listProcesses());
      } catch (error) {
        console.error("Listing processes failed", error);
      }
      for (const record of active) {
        try {
          await this.observe(record, tree);
        } catch (error) {
          console.error("Observing a review failed", error);
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Whether the run's root is still the process that was started (not a reused pid). */
  private rootRunning(record: RunRecord, tree: ProcessTree): boolean {
    if (record.rootPid === undefined) return false;
    const root = tree.get(record.rootPid);
    if (!root) return false;
    if (record.launched) return !record.launched.hasExited();
    return record.rootStartedAtMs === undefined || root.startedAtMs === record.rootStartedAtMs;
  }

  private async observe(record: RunRecord, tree: ProcessTree | undefined): Promise<void> {
    const { state, context } = record;
    if (record.finalizing) return;
    if (record.parser && record.launched) await this.readOutput(record, false);

    let rootAlive = tree !== undefined && this.rootRunning(record, tree);
    let entireRunning = false;
    if (tree && record.rootPid !== undefined && rootAlive) {
      const rootIsEntire = state.origin === "external" || context.settings?.mode === "profile";
      const observation = inspectReviewTree(tree, record.rootPid, { rootIsEntire });
      record.rootStartedAtMs ??= tree.get(record.rootPid)?.startedAtMs;
      for (const identity of observation.identities) record.identities.set(identity.pid, identity.startedAtMs);
      if (observation.entire) {
        record.sawEntire = true;
        record.entireStartedAtMs ??= observation.entire.startedAtMs;
        entireRunning = true;
      }
      applyObservedProcesses(state, observation, this.deps.now().toISOString());
      for (const process of observation.reviewers) {
        // The same process the reviewer row was made for: a reused pid belongs to another row.
        const startedAt = new Date(process.startedAtMs).toISOString();
        const reviewer = state.reviewers.find((entry) => entry.pid === process.pid && entry.startedAt === startedAt);
        if (reviewer) record.reviewerPids.set(reviewer.key, process.descendantPids);
      }
    }

    const markerFile = context.settings?.markerFile;
    if (markerFile) {
      const roundRunning = await this.deps.markerExists(context.repo.gitDir, markerFile);
      state.gate = { ...state.gate, roundRunning };
      if (record.rootPid === undefined && state.origin === "external") rootAlive = roundRunning;
    }

    const parser = record.parser;
    const before = state.phase;
    state.phase = nextPhase(state.phase, {
      launched: record.launched !== undefined || state.origin === "external",
      reviewersSeen: state.reviewers.length > 0,
      judging: state.judge !== undefined || parser?.reviewersDone === true,
      // Entire printed its result while still running, or a command that wraps Entire keeps
      // running after Entire's review ended.
      entireDone:
        parser?.complete === true ||
        (tree !== undefined && rootAlive && record.sawEntire && !entireRunning && state.origin === "plugin"),
    });
    if (state.phase !== before && state.phase !== "stopping") {
      if (state.phase === "finishing") state.subStep = `Waiting for ${formatCommandLine(state.command)} to finish`;
      else if (state.phase === "reviewing" || state.phase === "judging") delete state.subStep;
    }
    await this.pollActivity(record);
    this.touch(record);

    if (state.origin === "external" && tree && !rootAlive) await this.completeExternalRun(record);
  }

  private reviewerProcesses(record: RunRecord): ReviewerProcessInfo[] {
    const { state } = record;
    return state.reviewers.map((reviewer) => ({
      key: reviewer.key,
      agent: reviewer.agent,
      ...(reviewer.pid !== undefined ? { pid: reviewer.pid } : {}),
      ...(record.reviewerPids.has(reviewer.key) ? { descendantPids: record.reviewerPids.get(reviewer.key) } : {}),
      startedAt: reviewer.startedAt ?? state.startedAt ?? state.createdAt,
      ...(reviewer.model ? { model: reviewer.model } : {}),
    }));
  }

  /** Live activity while reviewers run: one tracker per run, polled on the observation cadence. */
  private async pollActivity(record: RunRecord): Promise<void> {
    const { state, context } = record;
    if (state.phase !== "reviewing" && state.phase !== "judging") return;
    if (record.trackerBusy || !state.reviewers.some((reviewer) => reviewer.pid !== undefined)) return;
    record.tracker ??= this.createTracker({
      checkout: context.cwd,
      gitCommonDir: context.repo.commonDir,
      runStartedAt: state.startedAt ?? state.createdAt,
      reviewers: () => this.reviewerProcesses(record),
      ...(record.checkoutBefore?.head ? { headCommit: record.checkoutBefore.head } : {}),
    });
    record.trackerBusy = true;
    try {
      const results = await record.tracker.poll();
      // A reply that arrives once the run is being finalized or has ended is out of date: the
      // manifest and Entire's output own the reviewers from here on.
      if (record.finalizing || isTerminalPhase(state.phase)) return;
      for (const [key, result] of results) {
        const reviewer = state.reviewers.find((entry) => entry.key === key);
        if (!reviewer) continue;
        applyActivityResult(reviewer, result, record.trackerSessionIds);
      }
    } catch (error) {
      console.error("Reading reviewer activity failed", error);
    } finally {
      record.trackerBusy = false;
    }
  }

  // ---------------------------------------------------------------- reviews started outside Paseo

  /**
   * One process snapshot (and the working directories read from it) shared by all queries,
   * including ones that arrive while it is still being taken.
   */
  private discoverySnapshot(fresh = false): Promise<{ tree: ProcessTree; cwds: Map<number, string | null> }> {
    const nowMs = this.deps.now().getTime();
    if (!fresh && this.discovery && nowMs - this.discovery.atMs < DISCOVERY_SNAPSHOT_MS) return this.discovery.snapshot;
    const snapshot = this.deps.listProcesses().then((processes) => ({ tree: new ProcessTree(processes), cwds: new Map<number, string | null>() }));
    const entry = { atMs: nowMs, snapshot };
    this.discovery = entry;
    snapshot.catch(() => {
      if (this.discovery === entry) this.discovery = undefined;
    });
    return snapshot;
  }

  /** The checkout (git toplevel) a directory belongs to, so nested worktrees are told apart. */
  private async checkoutOf(directory: string): Promise<string | null> {
    const nowMs = this.deps.now().getTime();
    const cached = this.checkoutOfCwd.get(directory);
    if (cached && nowMs - cached.atMs < CHECKOUT_CACHE_MS) return cached.toplevel;
    let toplevel: string | null;
    try {
      toplevel = (await this.deps.resolveRepo(directory)).toplevel;
    } catch {
      toplevel = null;
    }
    this.checkoutOfCwd.set(directory, { atMs: nowMs, toplevel });
    return toplevel;
  }

  /**
   * Finds reviews running in this workspace's checkout that the plugin did not start: `entire
   * review` processes whose working directory belongs to this checkout (not a nested worktree),
   * live reviewer sessions in Entire's session state for this checkout, and the gate's marker.
   */
  private async detectExternal(context: WorkspaceContext, force: boolean): Promise<void> {
    const nowMs = this.deps.now().getTime();
    const last = this.lastDetection.get(context.workspaceId);
    const interval = this.deps.detectionIntervalMs ?? 2_000;
    if (!force && last !== undefined && nowMs - last < interval) return;
    this.lastDetection.set(context.workspaceId, nowMs);

    // Start's check takes its own snapshot: a shared one may predate a review that just began.
    const { tree, cwds } = await this.discoverySnapshot(force);
    const owned = new Set<number>();
    for (const record of this.store.active()) {
      if (record.state.origin !== "plugin") continue;
      for (const pid of record.identities.keys()) owned.add(pid);
      if (record.rootPid !== undefined && this.rootRunning(record, tree)) {
        for (const pid of inspectReviewTree(tree, record.rootPid).pids) owned.add(pid);
      }
    }

    const candidates = tree.processes.filter((info) => isEntireReviewRun(info.args) && !owned.has(info.pid));
    const unread = candidates.filter((info) => !cwds.has(info.pid)).map((info) => info.pid);
    if (unread.length > 0) {
      const read = await this.deps.readProcessCwds(unread);
      for (const pid of unread) cwds.set(pid, read.get(pid) ?? null);
    }
    /** True or false when the process's working directory is known, undefined when it is not. */
    const inThisCheckout = async (info: ProcessInfo): Promise<boolean | undefined> => {
      const cwd = cwds.get(info.pid);
      if (!cwd) return undefined;
      if (!within(context.cwd, cwd)) return false;
      // A subdirectory of this checkout, but not a nested worktree or repository inside it.
      return cwd === context.cwd || (await this.checkoutOf(cwd)) === context.cwd;
    };
    const found = new Map<number, ProcessInfo>();
    for (const info of candidates) {
      if ((await inThisCheckout(info)) === true) found.set(info.pid, info);
    }
    for (const session of await this.sessions.read(context.repo.commonDir)) {
      if (!isLiveReviewSession(session, context.cwd) || session.ownerPid === undefined) continue;
      // The pid must still be the session's own process, not a later one that reused it.
      const owner = tree.get(session.ownerPid);
      if (!owner || !sameOwnerProcess(session.ownerStartedAtMs, owner.startedAtMs)) continue;
      const entire = tree.findAncestor(owner.pid, (info) => isEntireReviewRun(info.args));
      if (!entire || owned.has(entire.pid)) continue;
      // An observed working directory elsewhere outweighs session evidence.
      if ((await inThisCheckout(entire)) === false) continue;
      found.set(entire.pid, entire);
    }

    const external = this.store.activeFor(context.workspaceId).filter((record) => record.state.origin === "external");
    for (const info of found.values()) {
      if (external.some((record) => record.rootPid === info.pid && record.rootStartedAtMs === info.startedAtMs)) continue;
      const waiting = external.find((record) => record.rootPid === undefined);
      if (waiting) {
        this.attachExternalProcess(waiting, info);
        continue;
      }
      // Scoped to the workspace, so another workspace on the same checkout lists it too.
      const id = `outside-${context.workspaceId}-${info.pid}-${Math.floor(info.startedAtMs / 1000)}`;
      if (this.store.get(id)) continue;
      const record = this.createExternalRecord(context, id, info.startedAtMs);
      this.attachExternalProcess(record, info);
      this.store.add(record);
      external.push(record);
    }

    const markerFile = context.settings?.markerFile;
    const hasActive = () => this.store.activeFor(context.workspaceId).length > 0;
    if (
      markerFile &&
      !hasActive() &&
      (await this.deps.markerExists(context.repo.gitDir, markerFile)) &&
      // Another query may have added a run while the marker was being checked.
      !hasActive()
    ) {
      const record = this.createExternalRecord(context, `outside-round-${context.workspaceId}-${randomUUID()}`, nowMs);
      record.state.gate = { roundRunning: true };
      this.store.add(record);
    }
    if (this.store.active().length > 0) this.schedulePoll();
  }

  private createExternalRecord(context: WorkspaceContext, id: string, startedAtMs: number): RunRecord {
    const now = this.deps.now().toISOString();
    const record = this.newRecord(context, {
      id,
      workspaceId: context.workspaceId,
      repoKey: context.repo.key,
      cwd: context.cwd,
      command: [],
      origin: "external",
      phase: "starting",
      createdAt: now,
      startedAt: new Date(startedAtMs).toISOString(),
      updatedAt: now,
      checks: [],
      reviewers: [],
      stderrNotes: [],
      problems: [],
    });
    record.launchedAtMs = startedAtMs;
    return record;
  }

  private attachExternalProcess(record: RunRecord, info: ProcessInfo): void {
    record.rootPid = info.pid;
    record.rootStartedAtMs = info.startedAtMs;
    record.launchedAtMs = info.startedAtMs;
    record.entireStartedAtMs = info.startedAtMs;
    record.sawEntire = true;
    record.identities.set(info.pid, info.startedAtMs);
    record.state.pid = info.pid;
    record.state.command = commandWords(info.args);
    record.state.startedAt = new Date(info.startedAtMs).toISOString();
  }

  /** Ends an outside run: done only with a result Entire recorded for it, failed otherwise. */
  private async completeExternalRun(record: RunRecord): Promise<void> {
    if (record.finalizing) return;
    record.finalizing = true;
    record.exitedAtMs = this.deps.now().getTime();
    const { state } = record;
    markReviewersFinished(state, this.deps.now().toISOString());
    state.phase = "finishing";
    state.subStep = "Checking Entire's records";
    this.touch(record);
    const manifestFound = await this.applyRunManifest(record).catch(() => false);
    await this.refreshGate(record).catch(() => false);
    state.exitCode = null;
    if (!manifestFound) {
      state.failure = record.sawEntire
        ? "The review ended outside Paseo, and Entire recorded no result for it."
        : "The gate's round ended, and no Entire review result was found for it.";
      this.finish(record, "failed");
      return;
    }
    state.problems.push(
      ...postRunProblems({
        state,
        manifestExpected: true,
        manifestFound,
        checkoutChange: null,
        codexTrustPath: record.codexTrustPath,
      }),
    );
    this.finish(record, "done");
  }
}

export function defaultRunId(): string {
  return `run-${randomUUID()}`;
}

export type { ProcessIdentity };
