import path from "node:path";
import type { RepoLocation } from "../../shared/rpc";
import { type EntireSettings, entireSettingsSchema } from "../../shared/settings";
import type { ActivityTrackerOptions, ReviewerActivityResult } from "../../server/engine/activity-port";
import type { CheckoutState } from "../../server/engine/checkout";
import type { CommandOptions, CommandResult } from "../../server/engine/command";
import { ReviewEngine } from "../../server/engine/engine";
import type { FileReader } from "../../server/engine/entire-files";
import type { ExitInfo, LaunchSpec, LaunchedReview, OutputLines } from "../../server/engine/launcher";
import type { ProcessInfo } from "../../server/engine/processes";
import { CHECKOUT, COMMON_DIR, PROFILE_LIST, STATUS_JSON_CLEAN } from "../fixtures/entire";

/** A launched review whose output, processes and exit the test controls. */
export class FakeLaunch implements LaunchedReview {
  private stdoutQueue: string[] = [];
  private stderrQueue: string[] = [];
  private resolveExit!: (exit: ExitInfo) => void;
  readonly exited = new Promise<ExitInfo>((resolve) => {
    this.resolveExit = resolve;
  });
  disposed = false;
  private reaped = false;

  hasExited(): boolean {
    return this.reaped;
  }

  constructor(
    readonly pid: number | undefined,
    readonly spec: LaunchSpec,
  ) {}

  print(stdout: readonly string[], stderr: readonly string[] = []): void {
    this.stdoutQueue.push(...stdout);
    this.stderrQueue.push(...stderr);
  }

  exit(exit: Partial<ExitInfo> = {}): void {
    if (this.reaped) return;
    this.reaped = true;
    this.resolveExit({ exitCode: 0, signal: null, ...exit });
  }

  async readOutput(): Promise<OutputLines> {
    const lines = { stdout: this.stdoutQueue, stderr: this.stderrQueue };
    this.stdoutQueue = [];
    this.stderrQueue = [];
    return lines;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
  }
}

type CommandHandler = (argv: readonly string[], options: CommandOptions) => Promise<Partial<CommandResult>> | Partial<CommandResult>;

export const REPO: RepoLocation = {
  key: CHECKOUT,
  toplevel: CHECKOUT,
  gitDir: COMMON_DIR,
  commonDir: COMMON_DIR,
  isWorktree: false,
};

export class FakeSystem {
  nowMs = Date.UTC(2026, 0, 2, 3, 4, 0);
  processes: ProcessInfo[] = [];
  cwds = new Map<number, string>();
  files: Record<string, string> = {};
  fileTimes: Record<string, number> = {};
  fileReads = 0;
  /** Processes that ignore SIGTERM (they still die on SIGKILL). */
  ignoresTerm = new Set<number>();
  /** How many more times `processStart` fails, per pid. */
  startFailures = new Map<number, number>();
  /** When true, listing processes fails. */
  psFails = false;
  /** Processes that survive every signal. */
  unkillable = new Set<number>();
  /** Workspaces whose directory is the checkout. */
  workspaces = new Set(["ws-example"]);
  /** Marker checks and tracker polls wait for these. */
  markerGate: Promise<void> = Promise.resolve();
  pollGate: Promise<void> = Promise.resolve();
  markers = new Set<string>();
  executables = new Set(["entire"]);
  settings: EntireSettings = entireSettingsSchema.parse({
    repos: { [CHECKOUT]: { mode: "profile", profile: "quick" } },
  });
  commands: { argv: readonly string[]; options: CommandOptions }[] = [];
  handlers: [(argv: readonly string[]) => boolean, CommandHandler][] = [];
  launches: FakeLaunch[] = [];
  nextPid = 7000;
  signals: [number, string][] = [];
  alive = new Set<number>();
  /** pids sharing a process group with a root, by root pid. */
  groups = new Map<number, number[]>();
  checkouts: CheckoutState[] = [];
  /** Directories that are their own checkout (nested worktrees), mapped to their toplevel. */
  toplevels = new Map<string, string>();
  listings = { ps: 0, repo: 0 };
  /** When set, every sleep waits for `releaseSleeps()`. */
  holdSleeps = false;
  private sleepers: (() => void)[] = [];

  releaseSleeps(): void {
    this.holdSleeps = false;
    for (const wake of this.sleepers.splice(0)) wake();
  }
  trackers: ActivityTrackerOptions[] = [];
  activity = new Map<string, ReviewerActivityResult>();
  trackerClosed = 0;
  private runCounter = 0;

  constructor() {
    this.on((argv) => argv[1] === "version", () => ({ exitCode: 0, stdout: "Entire CLI 0.13.2\n" }));
    this.on((argv) => argv[1] === "status" && argv[2] === "--json", () => ({ exitCode: 0, stdout: STATUS_JSON_CLEAN }));
    this.on((argv) => argv[1] === "status", () => ({ exitCode: 0, stdout: "● Enabled · branch feature/parser\n" }));
    this.on((argv) => argv[1] === "review" && argv[2] === "--list", () => ({ exitCode: 0, stdout: PROFILE_LIST }));
  }

  /** Later handlers win. */
  on(matches: (argv: readonly string[]) => boolean, handler: CommandHandler): void {
    this.handlers.unshift([matches, handler]);
  }

  advance(ms: number): void {
    this.nowMs += ms;
  }

  /** Start times are whole seconds, as `ps` lstart reports them. */
  process(pid: number, ppid: number, args: string, ageSeconds = 5): ProcessInfo {
    const info = { pid, ppid, startedAtMs: Math.floor((this.nowMs - ageSeconds * 1000) / 1000) * 1000, args };
    this.processes = [...this.processes.filter((entry) => entry.pid !== pid), info];
    this.alive.add(pid);
    return info;
  }

  kill(pid: number): void {
    this.processes = this.processes.filter((entry) => entry.pid !== pid);
    this.alive.delete(pid);
  }

  get lastLaunch(): FakeLaunch {
    const launch = this.launches[this.launches.length - 1];
    if (!launch) throw new Error("Nothing was launched");
    return launch;
  }

  fileReader(): FileReader {
    return {
      readFile: async (file) => {
        if (!(file in this.files)) throw new Error(`ENOENT ${file}`);
        this.fileReads += 1;
        return this.files[file] as string;
      },
      stat: async (file) => {
        if (!(file in this.files)) throw new Error(`ENOENT ${file}`);
        return { mtimeMs: this.fileTimes[file] ?? 0, size: (this.files[file] as string).length };
      },
      readdir: async (directory) => {
        const names = Object.keys(this.files)
          .filter((file) => path.dirname(file) === directory)
          .map((file) => path.basename(file));
        if (names.length === 0) throw new Error(`ENOENT ${directory}`);
        return names;
      },
    };
  }

  engine(overrides: Partial<ConstructorParameters<typeof ReviewEngine>[0]> = {}): ReviewEngine {
    return new ReviewEngine({
      now: () => new Date(this.nowMs),
      newRunId: () => `run-${++this.runCounter}`,
      baseEnv: {
        PATH: "/usr/bin:/bin",
        HOME: "/tmp/example-home",
        CLAUDECODE: "1",
        CLAUDE_CODE_SESSION_ID: "00000000-0000-4000-8000-00000000ffff",
      },
      homeDir: "/tmp/example-home",
      run: async (argv, options) => {
        this.commands.push({ argv, options });
        const handler = this.handlers.find(([matches]) => matches(argv));
        const result = handler ? await handler[1](argv, options) : { exitCode: 127, startError: "not found" };
        return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, aborted: false, truncated: false, ...result };
      },
      launch: async (spec) => {
        const launch = new FakeLaunch(this.nextPid++, spec);
        this.launches.push(launch);
        return launch;
      },
      listProcesses: async () => {
        this.listings.ps += 1;
        if (this.psFails) throw new Error("ps failed");
        return [...this.processes];
      },
      processStart: async (pid) => {
        const failures = this.startFailures.get(pid) ?? 0;
        if (failures > 0) {
          this.startFailures.set(pid, failures - 1);
          throw new Error("ps failed");
        }
        return this.processes.find((entry) => entry.pid === pid)?.startedAtMs ?? null;
      },
      readProcessCwds: async (pids) => new Map(pids.flatMap((pid) => (this.cwds.has(pid) ? [[pid, this.cwds.get(pid) as string]] : []))),
      workspaceDirectory: async (workspaceId) => (this.workspaces.has(workspaceId) ? CHECKOUT : null),
      resolveRepo: async (cwd) => {
        this.listings.repo += 1;
        const toplevel = [...this.toplevels.keys()].find((prefix) => cwd === prefix || cwd.startsWith(`${prefix}/`));
        return toplevel ? { ...REPO, toplevel: this.toplevels.get(toplevel) as string } : REPO;
      },
      readSettings: async () => ({ ok: true, settings: this.settings }),
      files: this.fileReader(),
      readFile: async (file) => this.files[file] ?? null,
      resolveExecutable: async (program) =>
        this.executables.has(program) ? (program.includes("/") ? path.resolve(CHECKOUT, program) : `/opt/tools/bin/${program}`) : null,
      markerExists: async (gitDir, markerFile) => {
        await this.markerGate;
        return this.markers.has(path.join(gitDir, markerFile));
      },
      snapshotCheckout: async () =>
        this.checkouts.shift() ?? { head: "0123456789abcdef", entries: new Map(), incomplete: false },
      signal: (pid, signal) => {
        this.signals.push([pid, signal]);
        const targets = pid < 0 ? [-pid, ...(this.groups.get(-pid) ?? [])] : [pid];
        for (const target of targets) {
          if (signal === "SIGTERM" && this.ignoresTerm.has(target)) continue;
          if (this.unkillable.has(target)) continue;
          this.kill(target);
          for (const launch of this.launches) if (launch.pid === target) launch.exit({ exitCode: null, signal: signal as NodeJS.Signals });
        }
      },
      sleep: () =>
        this.holdSleeps ? new Promise<void>((resolve) => this.sleepers.push(resolve)) : Promise.resolve(),
      pollIntervalMs: 0,
      detectionIntervalMs: 0,
      createActivityTracker: (options) => {
        this.trackers.push(options);
        return {
          poll: async () => {
            await this.pollGate;
            return new Map(this.activity);
          },
          close: () => {
            this.trackerClosed += 1;
          },
        };
      },
      ...overrides,
    });
  }
}

/** Lets background work (the run's checks, launch and completion) proceed. */
export async function settle(condition?: () => boolean): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (condition?.()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (condition && !condition()) throw new Error("Condition not reached");
}
