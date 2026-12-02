// Drives the test daemon's web UI with Playwright and screenshots every state of the plugin, at
// desktop and phone width, in light and dark theme. Run it through screenshot.sh, which checks
// the test daemon and passes the settings below. Four browser contexts watch the same workspace,
// so one scripted review is captured in all of them at the same moment.
//
// Environment (set by screenshot.sh): PASEO_TEST_HOME, PASEO_TEST_PORT, PASEO_TEST_PLUGIN_ID,
// UI_TEST_FIXTURE_REPO, UI_TEST_SCREENS.
// Options:
//   --states a,b,...        only these states (default: all fake states, in order; none with
//                           --real-repo). "failure-states" adds the opt-in failure scenarios
//                           (error states the plugin shows when its own requests fail), saved in
//                           screens/failure-states/; they inject faults through the plugin's
//                           harness-only hook (server/test-faults.ts) and need a set-up repository
//   --views a,b,...         only these views (desktop-light, desktop-dark, phone-light, phone-dark)
//   --real-repo <path>      also run one real Entire review in that checkout (profile mode); the
//                           daemon must run with --real-agents and the path must be a project
//   --profile <name>        the Entire profile for --real-repo (default: review); a checkout
//                           already set up with another profile (or a custom command) is
//                           refused, not changed, whether or not --profile is given
//   --real-timeout <min>    how long to wait for the real review (default: 30)
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { chromium } from "playwright";

// The harness's guards: checked writes anchored to the test home, and process records.
const { claimRecord, normalizePort, recordState, releaseRecord, safeOps } = createRequire(import.meta.url)("./fake/harness.cjs");

const env = process.env;
const TEST_HOME = fs.realpathSync(required("PASEO_TEST_HOME"));
// Normalized (no leading zeros) before any check: "06767" is port 6767.
const PORT = String(normalizePort(env.PASEO_TEST_PORT || "6871") ?? "invalid");
const BASE_URL = `http://127.0.0.1:${PORT}`;
const ISOLATED_HOME = env.UI_TEST_ISOLATED_HOME || path.join(TEST_HOME, "home");
const RUN_DIR = path.join(TEST_HOME, "run");
const CAPTURE_FILE = path.join(RUN_DIR, "capture.json");
const PLUGIN_ID = env.PASEO_TEST_PLUGIN_ID || "paseo-entire-ui-test";
const FIXTURE_REPO = required("UI_TEST_FIXTURE_REPO");
/** The test daemon's workspace for --real-repo, found by its folder (set by screenshot.sh). */
const REAL_WORKSPACE_ID = env.UI_TEST_REAL_WORKSPACE_ID || "";
const OUT_DIR = env.UI_TEST_SCREENS || path.join(TEST_HOME, "screens");
const FAKE_DIR = path.join(TEST_HOME, "fake");
const MODE_FILE = path.join(FAKE_DIR, "mode");
/** Faults the plugin injects in the test daemon, read through PASEO_ENTIRE_UI_TEST_FAULTS (fake mode only). */
const FAULTS_FILE = path.join(FAKE_DIR, "faults.json");
/** A delay for the fake gate's status command, to hold a finished run in "finishing". */
const STATUS_DELAY_FILE = path.join(FAKE_DIR, "status-delay");
const FAILURE_DIR = "failure-states";
const WORKSPACE = "feature/parser";
const PANEL_TAB = `workspace-tab-plugin_workspace_${PLUGIN_ID.length}_${PLUGIN_ID}_7_reviews`;
const PANEL_MENU_ITEM = `workspace-new-tab-menu-plugin:${PLUGIN_ID}:reviews`;

const ALL_VIEWS = [
  { name: "desktop-light", phone: false, options: { viewport: { width: 1440, height: 900 }, colorScheme: "light" } },
  { name: "desktop-dark", phone: false, options: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" } },
  {
    name: "phone-light",
    phone: true,
    options: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "light" },
  },
  {
    name: "phone-dark",
    phone: true,
    options: { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: "dark" },
  },
];

const FAKE_STATES = [
  "panel-setup",
  "settings",
  "panel-ready",
  "reviewing",
  "judging",
  "complete",
  "timeline-details",
  "send-findings",
  "reviewer-failed",
  "reviewer-unrecorded",
  "stop",
  "outside-paseo",
  "history",
  "remove-dialog",
];

/** Opt-in: only with --states failure-states (or by name). Run in this order. */
const FAILURE_STATES = ["failure-setup", "failure-gate", "failure-judge-finished", "failure-send", "failure-results"];

function required(name) {
  if (!env[name]) throw new Error(`${name} is not set; run scripts/ui-test/screenshot.sh`);
  return env[name];
}

function parseArgs(argv) {
  const args = { states: undefined, views: ALL_VIEWS.map((view) => view.name), profile: "review", realTimeoutMin: 30 };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => {
      index += 1;
      if (argv[index] === undefined) throw new Error(`${flag} needs a value`);
      return argv[index];
    };
    if (flag === "--states") args.states = value().split(",");
    else if (flag === "--views") args.views = value().split(",");
    else if (flag === "--real-repo") args.realRepo = path.resolve(value());
    else if (flag === "--profile") args.profile = value();
    else if (flag === "--real-timeout") {
      const minutes = Number(value());
      if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`--real-timeout needs a positive number of minutes, not ${argv[index]}`);
      args.realTimeoutMin = minutes;
    } else throw new Error(`unknown option ${flag}`);
  }
  args.states ??= args.realRepo ? [] : FAKE_STATES;
  args.states = args.states.flatMap((state) => (state === "failure-states" ? FAILURE_STATES : [state]));
  return args;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const log = (...parts) => console.log(`[${new Date().toISOString().slice(11, 19)}]`, ...parts);
const saved = [];
/** UI problems found on the way: the run goes on and reports them at the end. */
const problems = [];

function problem(view, state, message) {
  problems.push(`${state} (${view.name}): ${message}`);
  log(`PROBLEM ${state} (${view.name}): ${message}`);
}

/** After Paseo's "ran into a problem" screen, reload and go back to the panel. */
async function recover(view, state) {
  const crash = view.page.getByText("Paseo ran into a problem.", { exact: true }).first();
  if (!(await isVisible(crash))) return false;
  const details = await view.page.locator("body").innerText().catch(() => "");
  const message = /Message: (.*)/.exec(details)?.[1] ?? "the app crashed";
  problem(view, state, `the app crashed: ${message}`);
  await openWorkspace(view);
  await openPanel(view);
  return true;
}

function visible(page, testId) {
  return page.getByTestId(testId).locator("visible=true").first();
}

function panel(view) {
  return visible(view.page, "workspace-explorer-sidebar");
}

async function isVisible(locator) {
  return locator.isVisible().catch(() => false);
}

async function shot(view, name) {
  if (!view.phone) await view.page.mouse.move(2, view.options.viewport.height - 2);
  await sleep(500);
  const file = path.join(OUT_DIR, `${name}--${view.name}.png`);
  // Checked right before writing: under the test home, no symlinked components. Animations are
  // stopped so a capture does not depend on the frame it lands on.
  await view.page.screenshot({ path: safeOps(TEST_HOME).target(file), animations: "disabled" });
  saved.push(file);
}

/**
 * Opens a workspace: the scratch repository's by its branch name, or with `id` exactly that
 * workspace (its sidebar row is `sidebar-workspace-row-<server id>:<workspace id>`). A row that is
 * not found fails the step; another checkout with the same branch name is never chosen.
 */
async function openWorkspace(view, workspace = WORKSPACE, id = "") {
  const { page } = view;
  await page.goto(`${BASE_URL}/`, { waitUntil: "domcontentloaded" });
  const rows = page.locator('[data-testid^="sidebar-workspace-row-"]');
  const row = (id ? rows.and(page.locator(`[data-testid$=":${id}"]`)) : rows.filter({ hasText: workspace })).locator("visible=true").first();
  if (view.phone) {
    // The app may reopen the last workspace; otherwise pick it from the menu. By id, always pick
    // it: the title shows a branch name, which another checkout can share.
    const menu = visible(page, "menu-button");
    await menu.waitFor({ timeout: 30_000 });
    await sleep(1_000);
    const title = visible(page, "workspace-header-title");
    if (id || !((await isVisible(title)) && (await title.innerText()).trim() === workspace)) {
      await menu.click();
      await row.click({ timeout: 30_000 });
    }
  } else {
    await row.click({ timeout: 30_000 });
  }
  await visible(page, "workspace-explorer-toggle").waitFor({ timeout: 30_000 });
  // Paseo's own "set up worktree scripts" hint is not part of this plugin.
  const dismiss = page.locator('[data-testid^="worktree-setup-callout-"][data-testid$="-dismiss"]').locator("visible=true").first();
  if (await isVisible(dismiss)) await dismiss.click();
}

async function openPanel(view) {
  const { page } = view;
  if (!(await isVisible(panel(view)))) {
    await visible(page, "workspace-explorer-toggle").click();
    await panel(view).waitFor({ timeout: 15_000 });
  }
  const tab = visible(page, PANEL_TAB);
  if (await isVisible(tab)) {
    await tab.click();
  } else {
    await panel(view).getByTestId("workspace-new-tab-button").click();
    await visible(page, PANEL_MENU_ITEM).click();
  }
  await panel(view).getByText("Entire Reviews", { exact: true }).last().waitFor({ timeout: 15_000 });
}

/** On a phone the explorer covers the chat: close it to see the agent's timeline. */
async function showChat(view) {
  if (view.phone && (await isVisible(panel(view)))) {
    await panel(view).getByTestId("workspace-explorer-toggle").click();
    await sleep(600);
  }
}

/** Screenshots the panel in every view, and the agent chat too where it is not beside it. */
async function captureAll(views, name, { chat = false } = {}) {
  await Promise.all(
    views.map(async (view) => {
      await shot(view, name);
      if (chat && view.phone) {
        await showChat(view);
        await shot(view, `${name}-chat`);
        await openPanel(view);
      }
    }),
  );
  log(`captured ${name}`);
}

/**
 * Fake `entire review` processes the fakes recorded in the test home, verified by start time.
 * A record that cannot be checked counts as running, so waits for an end never pass on it.
 */
function fakeProcesses() {
  const dir = path.join(RUN_DIR, "procs");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch (error) {
    // No folder: nothing ran yet. A folder that cannot be listed proves nothing either way.
    return error && error.code === "ENOENT" ? "" : "unreadable";
  }
  const running = [];
  for (const name of names) {
    const file = path.join(dir, name);
    let role;
    try {
      role = JSON.parse(fs.readFileSync(file, "utf8")).role;
    } catch (error) {
      // Removed meanwhile: gone. Unreadable or half written: it may be a running review, so an
      // end is never accepted on it; the next poll checks it again.
      if (!error || error.code !== "ENOENT") running.push(name);
      continue;
    }
    if (role !== "entire review") continue;
    const state = recordState(file, TEST_HOME);
    if (state.state !== "gone") running.push(state.pid ?? name);
  }
  return running.join(" ");
}

async function waitFor(condition, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const reviewStarted = () => waitFor(() => fakeProcesses() !== "", 30_000, "the fake review to start");
const reviewEnded = (timeoutMs = 180_000) => waitFor(() => fakeProcesses() === "", timeoutMs, "the fake review to end");

function setMode(mode) {
  safeOps(TEST_HOME).write(MODE_FILE, `${mode}\n`);
}

/** The faults the plugin injects (see server/test-faults.ts); null removes them all. */
function setFaults(faults) {
  if (faults === null) safeOps(TEST_HOME).remove(FAULTS_FILE);
  else safeOps(TEST_HOME).write(FAULTS_FILE, `${JSON.stringify(faults)}\n`);
}

function failing(code, message) {
  return { fail: { code, message } };
}

/** The fake gate's status command delay in milliseconds; 0 removes it. */
function setStatusDelay(ms) {
  if (ms > 0) safeOps(TEST_HOME).write(STATUS_DELAY_FILE, `${ms}\n`);
  else safeOps(TEST_HOME).remove(STATUS_DELAY_FILE);
}

/** Loads the app again in every view: the panel's cached requests start over. */
async function reloadPanels(views) {
  await Promise.all(views.map((view) => openWorkspace(view).then(() => openPanel(view))));
}

/** Scrolls the panel in every view so `text` is on screen. */
async function scrollPanelsTo(views, text) {
  await Promise.all(views.map((view) => panel(view).getByText(text).first().scrollIntoViewIfNeeded().catch(() => {})));
  await sleep(600);
}

async function clickInPanels(views, name) {
  await Promise.all(views.map((view) => panel(view).getByRole("button", { name, exact: true }).last().click()));
}

async function openSendDialog(view) {
  await panel(view).getByText("Send findings to agent", { exact: true }).last().click();
  await view.page.getByText("Send findings to an agent", { exact: true }).locator("visible=true").first().waitFor({ timeout: 15_000 });
}

async function closeSendDialog(view) {
  await view.page.getByRole("button", { name: "Cancel", exact: true }).locator("visible=true").last().click();
  await sleep(600);
}

/**
 * Ticks "sending may interrupt …" when the dialog asks for it (the mock agent cannot steer), so a
 * disabled Send in a capture is down to the state shown, not to that confirmation.
 */
async function confirmSend(view) {
  const box = view.page.getByRole("checkbox").locator("visible=true").first();
  // The dialog keeps the confirmation between openings: tick it only when it is not ticked.
  if ((await isVisible(box)) && !(await box.isChecked().catch(() => false))) await box.click();
}

/** Opens the send dialog in every view, waits for `text` in it, screenshots it and closes it. */
async function captureSendDialog(views, name, text, { confirm = false, scrollTo } = {}) {
  await Promise.all(
    views.map(async (view) => {
      await openSendDialog(view);
      const target = view.page.getByText(text).locator("visible=true").first();
      await target.waitFor({ timeout: 60_000 });
      if (confirm) await confirmSend(view);
      // On a phone the dialog is a sheet that scrolls: the state shown must be on screen.
      await (scrollTo ? scrollTo(view.page).locator("visible=true").first() : target).scrollIntoViewIfNeeded().catch(() => {});
      await sleep(800);
      await shot(view, `${FAILURE_DIR}/${name}`);
      await closeSendDialog(view);
    }),
  );
  log(`captured ${FAILURE_DIR}/${name}`);
}

/** The failure scenarios need a set-up repository: the fake form, as the "settings" state saves it. */
async function prepareFailureStates(views) {
  safeOps(TEST_HOME).mkdir(path.join(OUT_DIR, FAILURE_DIR));
  setFaults(null);
  setStatusDelay(0);
  setMode("success");
  if (await isVisible(panel(views[0]).getByText("Set up this repository", { exact: true }).last())) await STEPS.settings(views, views);
  await waitPanelText(views, /^Ready/, 60_000);
}

const INJECTED = "injected by the UI test";

async function startFromAgent(view) {
  const { page } = view;
  await showChat(view);
  const input = page.getByLabel("Message agent...").locator("visible=true").first();
  await input.click();
  await input.pressSequentially("/entire-review", { delay: 20 });
  await sleep(800);
  await page.keyboard.press("Enter");
  await sleep(300);
  if ((await input.inputValue()).trim().startsWith("/entire-review")) await page.keyboard.press("Enter");
}

async function startFromPanel(view) {
  await panel(view).getByText("Start review", { exact: true }).last().click();
}

async function waitPanelText(views, text, timeoutMs) {
  await Promise.all(views.map((view) => panel(view).getByText(text).first().waitFor({ timeout: timeoutMs })));
}

async function fillRepoForm(view, fields) {
  const { page } = view;
  if (fields.mode === "command") {
    await page.getByRole("button", { name: /^Runs:/ }).locator("visible=true").first().click();
    await page.getByText("Custom command", { exact: true }).locator("visible=true").last().click();
    await page.getByLabel("Command", { exact: true }).locator("visible=true").first().fill(fields.command);
  } else {
    await page.getByLabel("Profile", { exact: true }).locator("visible=true").first().fill(fields.profile);
  }
  if (fields.statusCommand) {
    await page.getByLabel("Status command (optional)").locator("visible=true").first().fill(fields.statusCommand);
  }
  if (fields.markerFile) {
    await page.getByLabel("Round running marker (optional)").locator("visible=true").first().fill(fields.markerFile);
  }
  await sleep(800);
}

async function saveRepoForm(view) {
  const { page } = view;
  await page.getByRole("button", { name: "Save", exact: true }).locator("visible=true").first().click();
  const saved = page.getByText("Saved", { exact: true }).first();
  const error = page.getByText(/Not saved|could not be saved|Invalid input/).first();
  await Promise.race([saved.waitFor({ timeout: 20_000 }), error.waitFor({ timeout: 20_000 }).then(async () => {
    throw new Error(`saving the settings failed: ${await error.innerText()}`);
  })]);
}

/** One argument for the settings' command line, quoted when it holds anything but plain characters. */
function argument(value) {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`;
}

const fakeForm = {
  mode: "command",
  command: `${argument(`${FAKE_DIR}/bin/review-gate`)} run`,
  statusCommand: `${argument(`${FAKE_DIR}/bin/review-gate`)} status`,
  markerFile: "review-gate/lock",
};

/** The fake states, in order; each leaves the UI where the next one starts. */
const STEPS = {
  async "panel-setup"(views) {
    await captureAll(views, "01-panel-setup");
  },

  async settings(views, [main, ...others]) {
    await Promise.all(
      views.map(async (view) => {
        await panel(view).getByText("Set up this repository", { exact: true }).last().click();
        await view.page.getByLabel("Main checkout").locator("visible=true").first().waitFor({ timeout: 15_000 });
        await view.page.getByText(/^Found: /).first().waitFor({ timeout: 15_000 });
        await fillRepoForm(view, fakeForm);
      }),
    );
    await captureAll(views, "02-settings-form");
    await saveRepoForm(main);
    for (const view of others) {
      await view.page.getByRole("button", { name: "Cancel", exact: true }).locator("visible=true").first().click();
    }
    // The label is the remote's owner/name, or the folder name while an older lookup is cached.
    await Promise.all(views.map((view) => view.page.getByText(/^acme[-/]api$/).locator("visible=true").first().waitFor({ timeout: 20_000 })));
    await captureAll(views, "03-settings-list");
    await Promise.all(views.map(async (view) => {
      await openWorkspace(view);
      await openPanel(view);
    }));
  },

  async "panel-ready"(views) {
    await waitPanelText(views, /^Ready/, 60_000);
    await waitPanelText(views, "Gate status", 30_000);
    await captureAll(views, "04-panel-ready");
  },

  async reviewing(views, [main]) {
    setMode("slow");
    await startFromAgent(main);
    await reviewStarted();
    // Starting from the chat closed the panel on a phone: open it again in every view.
    await openPanel(main);
    await waitPanelText(views, /reviewers working/, 30_000);
    await sleep(14_000);
    await captureAll(views, "05-reviewing", { chat: true });
  },

  async judging(views) {
    await waitPanelText(views, /is combining the reviews/, 120_000);
    await sleep(3_000);
    await captureAll(views, "06-judging", { chat: true });
  },

  async complete(views) {
    await reviewEnded();
    await waitPanelText(views, /Review complete/, 60_000);
    await sleep(2_000);
    await captureAll(views, "07-complete", { chat: true });
  },

  async "timeline-details"(views) {
    await Promise.all(
      views.map(async (view) => {
        await showChat(view);
        const chat = visible(view.page, "agent-chat-scroll");
        // The row's label ends with "Show details" or "Hide details".
        await chat.getByRole("button", { name: /Show details$/ }).last().click();
        await sleep(800);
        await shot(view, "08-timeline-details");
        await chat.getByRole("button", { name: /Hide details$/ }).last().click();
        if (view.phone) await openPanel(view);
      }),
    );
    log("captured 08-timeline-details");
  },

  async "send-findings"(views) {
    await Promise.all(
      views.map(async (view) => {
        await panel(view).getByText("Send findings to agent", { exact: true }).last().click();
        const opened = await view.page
          .getByText("Send findings to an agent", { exact: true })
          .locator("visible=true")
          .first()
          .waitFor({ timeout: 15_000 })
          .then(() => true, () => false);
        await sleep(1_500);
        await shot(view, "09-send-findings");
        if (opened) {
          await view.page.getByRole("button", { name: "Cancel", exact: true }).locator("visible=true").last().click();
        } else if (!(await recover(view, "send-findings"))) {
          problem(view, "send-findings", "the dialog did not open");
        }
      }),
    );
    log("captured 09-send-findings");
  },

  async "reviewer-failed"(views, [main]) {
    setMode("fail");
    await startFromPanel(main);
    await reviewStarted();
    await reviewEnded();
    await sleep(4_000);
    await captureAll(views, "10-reviewer-failed");
  },

  async "reviewer-unrecorded"(views, [main]) {
    setMode("unrecorded");
    await startFromPanel(main);
    await reviewStarted();
    await reviewEnded();
    await sleep(4_000);
    await captureAll(views, "11-reviewer-unrecorded");
  },

  async stop(views, [main]) {
    setMode("hang");
    await startFromPanel(main);
    await reviewStarted();
    await waitPanelText(views, /reviewers working/, 30_000);
    await sleep(6_000);
    await captureAll(views, "12-hang-running");
    // The confirmation in every view; only the first one confirms, the others keep running.
    await Promise.all(
      views.map(async (view) => {
        await panel(view).getByText("Stop", { exact: true }).last().click();
        const opened = await view.page
          .getByText("Stop this review?", { exact: true })
          .locator("visible=true")
          .first()
          .waitFor({ timeout: 10_000 })
          .then(() => true, () => false);
        await sleep(800);
        await shot(view, "13-stop-confirm");
        if (!opened && !(await recover(view, "stop-confirm"))) problem(view, "stop-confirm", "the confirmation did not open");
        if (opened && view !== main) {
          await view.page.getByRole("button", { name: "Keep running", exact: true }).locator("visible=true").last().click();
        }
      }),
    );
    log("captured 13-stop-confirm");
    if (!(await isVisible(main.page.getByText("Stop this review?", { exact: true }).locator("visible=true").first()))) {
      await panel(main).getByText("Stop", { exact: true }).last().click();
    }
    await main.page.getByRole("button", { name: "Stop review", exact: true }).locator("visible=true").last().click();
    await reviewEnded(60_000);
    await waitPanelText(views, /Review stopped/, 30_000);
    await sleep(2_000);
    await captureAll(views, "14-stopped");
  },

  async "outside-paseo"(views) {
    setMode("success");
    const child = spawn(path.join(FAKE_DIR, "bin", "review-gate"), ["run"], {
      cwd: FIXTURE_REPO,
      // The same isolated environment the test daemon gives its fakes.
      env: {
        HOME: ISOLATED_HOME,
        PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin:/usr/sbin:/sbin`,
        TMPDIR: path.join(TEST_HOME, "tmp"),
        CLAUDE_CONFIG_DIR: path.join(FAKE_DIR, "claude-home"),
        CODEX_HOME: path.join(FAKE_DIR, "codex-home"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
      },
      stdio: "ignore",
    });
    // Listen right away: the fake can end before the screenshots below are done, and a launch that
    // fails (a missing gate) fails this step instead of escaping the capture's cleanup.
    const exited = new Promise((resolve) => child.once("exit", resolve));
    const failed = new Promise((_, reject) => child.once("error", (error) => reject(new Error(`cannot run the fake review gate: ${error.message}`))));
    await Promise.race([reviewStarted(), failed]);
    await waitPanelText(views, "Outside Paseo", 60_000);
    await sleep(3_000);
    await captureAll(views, "15-outside-paseo");
    await Promise.race([exited, failed]);
    await sleep(6_000);
    await captureAll(views, "16-outside-paseo-done");
  },

  async history(views) {
    await Promise.all(
      views.map(async (view) => {
        await panel(view).getByText("History", { exact: true }).last().scrollIntoViewIfNeeded();
        await sleep(500);
      }),
    );
    await captureAll(views, "17-history");
  },

  /** Setup line: "Setup not checked" with the error and Try again, then a failed check over a kept result. */
  async "failure-setup"(views) {
    await prepareFailureStates(views);
    setFaults({ "checks.run": failing("internal", `the daemon could not run the checks (${INJECTED})`) });
    await reloadPanels(views);
    await waitPanelText(views, "Setup not checked", 60_000);
    await sleep(800);
    await captureAll(views, `${FAILURE_DIR}/setup-not-checked`);
    setFaults(null);
    await clickInPanels(views, "Try again to check the setup");
    await waitPanelText(views, /^Ready/, 60_000);
    setFaults({ "checks.run": failing("internal", `the daemon could not run the checks (${INJECTED})`) });
    await clickInPanels(views, "Check setup again");
    await waitPanelText(views, /^Could not check the setup again/, 60_000);
    await sleep(800);
    await captureAll(views, `${FAILURE_DIR}/setup-refresh-failed`);
    setFaults(null);
  },

  /** Gate card: the red error with Try again, then a failed refresh under a kept result. */
  async "failure-gate"(views) {
    setFaults({ "gate.status": failing("internal", `the daemon could not read the gate status (${INJECTED})`) });
    await reloadPanels(views);
    await waitPanelText(views, /^Could not get the gate status/, 60_000);
    await scrollPanelsTo(views, /^Could not get the gate status/);
    await captureAll(views, `${FAILURE_DIR}/gate-unavailable`);
    setFaults(null);
    await clickInPanels(views, "Try again to get the gate status");
    await Promise.all(views.map((view) => panel(view).getByText(/^Could not get the gate status/).first().waitFor({ state: "hidden", timeout: 60_000 })));
    await sleep(1_500);
    setFaults({ "gate.status": failing("internal", `the daemon could not read the gate status (${INJECTED})`) });
    await clickInPanels(views, "Refresh gate status");
    await waitPanelText(views, /^Could not refresh the gate status/, 60_000);
    await scrollPanelsTo(views, /^Could not refresh the gate status/);
    await captureAll(views, `${FAILURE_DIR}/gate-refresh-failed`);
    setFaults(null);
  },

  /** Timeline row: the judge has finished while the run is still finishing (a slow status command). */
  async "failure-judge-finished"(views, [main]) {
    // A clean panel: nothing left over from the scenarios before.
    await reloadPanels(views);
    setMode("success");
    // Under the engine's 30 s status command timeout: the run stays in "finishing" this long.
    setStatusDelay(25_000);
    try {
      await startFromAgent(main);
      await reviewStarted();
      await openPanel(main);
      // The fake review is over; the run waits for the slow status command now. The row's live
      // updates can lag, so each view loads the chat again until its row shows the judge finished.
      await reviewEnded();
      await Promise.all(
        views.map(async (view) => {
          const finished = /^Judge: .*, finished$/;
          for (let attempt = 0; ; attempt += 1) {
            if (attempt > 0) await openWorkspace(view);
            await showChat(view);
            const chat = visible(view.page, "agent-chat-scroll");
            await chat.getByRole("button", { name: /Show details$/ }).last().click();
            const shown = await chat.getByText(finished).last().waitFor({ timeout: attempt === 0 ? 12_000 : 5_000 }).then(() => true, () => false);
            if (shown) break;
            if (attempt >= 2) throw new Error(`the timeline row did not show the judge finished (${view.name})`);
          }
          await sleep(800);
          await shot(view, `${FAILURE_DIR}/timeline-judge-finished`);
          if (view.phone) await openPanel(view);
        }),
      );
      log(`captured ${FAILURE_DIR}/timeline-judge-finished`);
    } finally {
      setStatusDelay(0);
    }
    await waitPanelText(views, /^Review complete/, 120_000);
    // The gate status again without the delay, so the next captures show a plain result.
    await reloadPanels(views);
    await clickInPanels(views, "Refresh gate status");
    await Promise.all(views.map((view) => panel(view).getByText("Passed", { exact: true }).first().waitFor({ timeout: 90_000 })));
    await sleep(1_000);
  },

  /** Send dialog: a failed preview, Send waiting while it composes, a dimmed stale preview, a gone run. */
  async "failure-send"(views) {
    setFaults({ "findings.preview": failing("internal", `the daemon could not compose the message (${INJECTED})`) });
    await captureSendDialog(views, "send-preview-failed", /^Could not compose the message/, {
      scrollTo: (page) => page.getByRole("button", { name: "Try again to compose the message" }),
    });

    setFaults({ "findings.preview": { delayMs: 60_000 } });
    await captureSendDialog(views, "send-composing", "Composing the message…", { confirm: true });

    // The preview for no note first; then a note is typed while the new preview takes long.
    setFaults(null);
    await Promise.all(
      views.map(async (view) => {
        await openSendDialog(view);
        await view.page.getByText(/Entire review of/).locator("visible=true").first().waitFor({ timeout: 60_000 });
      }),
    );
    await Promise.all(
      views.map(async (view) => {
        // With the current preview, Send is disabled only while "may interrupt" is unticked.
        const send = view.page.getByRole("button", { name: /^Send to / }).locator("visible=true").first();
        if (await send.isDisabled()) await view.page.getByRole("checkbox").locator("visible=true").first().click();
      }),
    );
    setFaults({ "findings.preview": { delayMs: 60_000 } });
    await Promise.all(
      views.map(async (view) => {
        await view.page.getByPlaceholder("Instructions for the agent").locator("visible=true").first().fill("Please fix the medium finding first.");
        await sleep(1_500);
        await view.page.getByText(/Entire review of/).locator("visible=true").first().scrollIntoViewIfNeeded().catch(() => {});
        await sleep(500);
        await shot(view, `${FAILURE_DIR}/send-preview-stale`);
        await closeSendDialog(view);
      }),
    );
    log(`captured ${FAILURE_DIR}/send-preview-stale`);

    setFaults({ "findings.preview": failing("run_not_found", "Run not found.") });
    await captureSendDialog(views, "send-run-gone", "The full output of this run is no longer available.");
    setFaults(null);
  },

  /** Finished runs: the results error in a done run, the gone run, and the Output error of a failed run. */
  async "failure-results"(views, [main]) {
    setFaults({ "runs.detail": failing("internal", `the daemon could not read the run (${INJECTED})`) });
    await reloadPanels(views);
    await waitPanelText(views, /^Could not load the results/, 60_000);
    await scrollPanelsTo(views, /^Could not load the results/);
    await captureAll(views, `${FAILURE_DIR}/done-results-failed`);

    setFaults({ "runs.detail": failing("run_not_found", "Run not found.") });
    await reloadPanels(views);
    await waitPanelText(views, "The full output of this run is no longer available.", 60_000);
    await scrollPanelsTo(views, "The full output of this run is no longer available.");
    await captureAll(views, `${FAILURE_DIR}/done-results-gone`);
    setFaults(null);

    // A run that fails before Entire has a result, then its output fails to load.
    setMode("crash");
    try {
      await startFromPanel(main);
      await waitPanelText(views, /^Review failed/, 120_000);
    } finally {
      setMode("success");
    }
    setFaults({ "runs.detail": failing("internal", `the daemon could not read the run (${INJECTED})`) });
    await reloadPanels(views);
    await waitPanelText(views, /^Could not load the results/, 60_000);
    await scrollPanelsTo(views, /^Could not load the results/);
    await captureAll(views, `${FAILURE_DIR}/failed-output-failed`);
    setFaults(null);
  },

  /** The remove-repository confirmation, opened and cancelled in every view (a phone-width dialog check). */
  async "remove-dialog"(views) {
    await Promise.all(
      views.map(async (view) => {
        await panel(view).getByRole("button", { name: "Open Entire Reviews settings" }).last().click();
        await view.page.getByRole("button", { name: "Edit", exact: true }).locator("visible=true").first().click();
        await view.page.getByRole("button", { name: "Remove repository", exact: true }).locator("visible=true").first().click();
        const opened = await view.page
          .getByText(/^Remove acme[-/]api\?$/)
          .locator("visible=true")
          .first()
          .waitFor({ timeout: 10_000 })
          .then(() => true, () => false);
        await sleep(800);
        await shot(view, "18-remove-confirm");
        if (opened) {
          await view.page.getByRole("button", { name: "Cancel", exact: true }).locator("visible=true").last().click();
        } else if (!(await recover(view, "remove-confirm"))) {
          problem(view, "remove-confirm", "the confirmation did not open");
        }
        await openWorkspace(view);
        await openPanel(view);
      }),
    );
    log("captured 18-remove-confirm");
  },
};

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function realRun(views, args) {
  const [main] = views;
  // Opened by id only: a real review must start in the requested checkout and nowhere else.
  if (!REAL_WORKSPACE_ID) throw new Error("no workspace id for --real-repo; run it through screenshot.sh");
  const workspace = execFileSync("git", ["-C", args.realRepo, "rev-parse", "--abbrev-ref", "HEAD"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: ISOLATED_HOME, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" },
  }).trim();
  log(`real run in workspace ${workspace} (${REAL_WORKSPACE_ID})`);
  await Promise.all(views.map((view) => openWorkspace(view, workspace, REAL_WORKSPACE_ID).then(() => openPanel(view))));
  const setup = panel(main).getByText("Set up this repository", { exact: true }).last();
  if (await isVisible(setup)) {
    await setup.click();
    await main.page.getByText(/^Found: /).first().waitFor({ timeout: 15_000 });
    await fillRepoForm(main, { mode: "profile", profile: args.profile });
    await saveRepoForm(main);
    await openWorkspace(main, workspace, REAL_WORKSPACE_ID);
    await openPanel(main);
  } else {
    // Already set up: run only with the profile asked for (the default included), never
    // silently with another one.
    const subtitle = panel(main).getByText(new RegExp(` · ${escapeRegExp(`Profile: ${args.profile}`)}$`)).first();
    const matches = await subtitle.waitFor({ timeout: 15_000 }).then(() => true, () => false);
    if (!matches) throw new Error(`${args.realRepo} is set up with another profile or a custom command; change it in the settings to use --profile ${args.profile}`);
  }
  await waitPanelText(views, /^Ready|^Cannot start/, 120_000);
  await captureAll(views, "real-01-ready");
  await startFromPanel(main);
  const deadline = Date.now() + args.realTimeoutMin * 60_000;
  let index = 0;
  while (Date.now() < deadline) {
    // Never past the deadline: a short --real-timeout gets a short first wait.
    await sleep(Math.min(index === 0 ? 30_000 : 60_000, Math.max(0, deadline - Date.now())));
    index += 1;
    const done = await isVisible(panel(main).getByText(/^Review (complete|failed|stopped)/).first());
    await captureAll(views, done ? "real-03-finished" : `real-02-running-${String(index).padStart(2, "0")}`);
    if (done) return;
  }
  log("the real review did not finish in time; it keeps running in the test daemon");
}

/** Refuses anything but the test daemon of a verified test home. */
async function verifyTestDaemon() {
  if (PORT === "6767" || PORT === "invalid") throw new Error(`refusing port ${env.PASEO_TEST_PORT}`);
  const marker = JSON.parse(fs.readFileSync(path.join(TEST_HOME, ".paseo-entire-ui-test"), "utf8"));
  if (marker.harness !== "paseo-entire-ui-test" || marker.home !== TEST_HOME) throw new Error(`${TEST_HOME} is not a UI test home`);
  const expected = fs.readFileSync(path.join(TEST_HOME, "server-id"), "utf8").trim();
  const status = await (await fetch(`${BASE_URL}/api/status`, { signal: AbortSignal.timeout(5_000) })).json();
  if (status?.serverId !== expected) throw new Error(`${BASE_URL} is server ${status?.serverId}, not the test daemon ${expected}`);
}

/**
 * Records this capture (pid and start time) for stop.sh and remove.sh, created exclusively so of
 * two captures at once only one runs. screenshot.sh claims it first and then becomes this process
 * (exec), so a claim held by this pid is kept. Throws when it cannot be claimed or checked.
 */
function registerCapture() {
  try {
    claimRecord(TEST_HOME, CAPTURE_FILE, process.pid, "capture");
  } catch (error) {
    throw new Error(`not starting a capture: ${error.message}`);
  }
  process.on("exit", () => {
    try {
      // Only while it is still this capture's own record.
      releaseRecord(TEST_HOME, CAPTURE_FILE, process.pid);
    } catch {
      // Left for stop.sh, which tells a gone process from a running one.
    }
  });
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await verifyTestDaemon();
  registerCapture();
  safeOps(TEST_HOME).mkdir(OUT_DIR);
  const browser = await chromium.launch();
  /** Puts the fake mode back and closes the browser; a failed reset never keeps the browser open. */
  const cleanUp = async () => {
    try {
      setMode("success");
      // No injected fault or slow status command outlives the capture.
      setFaults(null);
      setStatusDelay(0);
    } catch (error) {
      console.error(`could not reset the fakes: ${error.message}`);
    } finally {
      await browser.close().catch(() => {});
    }
  };
  // stop.sh sends SIGTERM: close the browser, then exit.
  for (const signal of ["SIGTERM", "SIGINT"]) {
    process.once(signal, () => {
      void cleanUp().finally(() => process.exit(143));
    });
  }
  const views = [];
  try {
    for (const spec of ALL_VIEWS.filter((view) => args.views.includes(view.name))) {
      const context = await browser.newContext(spec.options);
      const page = await context.newPage();
      views.push({ ...spec, context, page });
    }
    if (views.length === 0) throw new Error("no views selected");
    log(`opening ${views.map((view) => view.name).join(", ")}`);
    if (args.states.length > 0) await Promise.all(views.map((view) => openWorkspace(view).then(() => openPanel(view))));
    for (const state of args.states) {
      const step = STEPS[state];
      if (!step) throw new Error(`unknown state ${state}; known: ${[...FAKE_STATES, "failure-states", ...FAILURE_STATES].join(", ")}`);
      log(`state ${state}`);
      await step(views, views);
    }
    if (args.realRepo) await realRun(views, args);
  } catch (error) {
    for (const view of views) {
      const file = path.join(OUT_DIR, `zz-error--${view.name}.png`);
      await Promise.resolve()
        .then(() => view.page.screenshot({ path: safeOps(TEST_HOME).target(file), animations: "disabled" }))
        .catch(() => {});
    }
    throw error;
  } finally {
    await cleanUp();
  }
  console.log(`\n${saved.length} screenshots in ${OUT_DIR}`);
  if (problems.length > 0) {
    console.log(`\n${problems.length} UI problem(s):\n${problems.map((line) => `  - ${line}`).join("\n")}`);
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
