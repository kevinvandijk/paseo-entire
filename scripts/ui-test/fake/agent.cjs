#!/usr/bin/env node
"use strict";
// A fake reviewer (or judge) for the UI test harness, installed as <test home>/fake/agents/claude
// and .../codex and started only by the fake `entire review` (entire.cjs). Its command line looks
// like a real reviewer's, so the plugin classifies it the same way. While it runs it writes what
// the plugin reads for live activity, in the fake agent homes the test daemon points
// CLAUDE_CONFIG_DIR and CODEX_HOME to:
//   - Entire's session state in <git common dir>/entire-sessions/<id>.json, owned by this process
//   - a Claude Code transcript or a Codex rollout with a few tool calls
// Settings come from FAKE_AGENT_* variables set by entire.cjs. Every fake exits within 15 minutes.
// Like the other fakes it runs only from a verified test home, on checkouts under its fixtures
// folder, and writes only inside the test home (see harness.cjs).

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FAKE_DIR = path.dirname(path.dirname(fs.realpathSync(__filename)));
const { harnessContext } = require(path.join(FAKE_DIR, "lib", "harness.cjs"));
const harness = harnessContext(__filename);

const program = path.basename(__filename);
const env = process.env;
const durationMs = Math.max(500, Number(env.FAKE_AGENT_MS) || 5000);
const exitCode = Number(env.FAKE_AGENT_EXIT) || 0;
const role = env.FAKE_AGENT_ROLE || "reviewer";
const cwd = harness.checkout(process.cwd());

/** A fake agent home from the environment; it must lie inside the test home. */
function agentHome(name) {
  if (!env[name]) {
    process.stderr.write(`fake: ${name} is not set; the test daemon sets it to a folder in the test home\n`);
    process.exit(3);
  }
  return harness.writable(env[name]);
}
const startedMs = Date.now();
const model = (() => {
  const index = process.argv.lastIndexOf("--model");
  return index > 0 ? process.argv[index + 1] : "model-x";
})();

const lifetime = setTimeout(() => process.exit(124), Math.min(durationMs, 15 * 60 * 1000) + 1000);
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => process.exit(143));

function iso(ms = Date.now()) {
  return new Date(ms).toISOString();
}

function appendJsonl(file, records) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}

const STEPS = [
  { tool: "Bash", input: { command: "git diff main...HEAD --stat" }, codex: ["git", "diff", "main...HEAD", "--stat"] },
  { tool: "Read", input: { file_path: path.join(cwd, "src/parser.ts") }, codex: ["sed", "-n", "1,80p", "src/parser.ts"] },
  { tool: "Grep", input: { pattern: "parseList", path: "src" }, codex: ["rg", "-n", "parseList", "src"] },
  { tool: "Read", input: { file_path: path.join(cwd, "test/parser.test.ts") }, codex: ["sed", "-n", "1,60p", "test/parser.test.ts"] },
  { tool: "Bash", input: { command: "git log --oneline -5" }, codex: ["git", "log", "--oneline", "-5"] },
];

function claudeWriter(sessionId) {
  const home = agentHome("CLAUDE_CONFIG_DIR");
  const file = path.join(home, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${sessionId}.jsonl`);
  const common = { sessionId, cwd, entrypoint: "sdk-cli" };
  let usage = 1200;
  return {
    file,
    start() {
      appendJsonl(file, [
        { type: "session-owner", sessionId },
        { type: "user", message: { role: "user", content: "Review the changes (fake prompt)." }, ...common, timestamp: iso() },
      ]);
    },
    step(index, step) {
      usage += 900;
      const id = `msg_fake_${index}`;
      appendJsonl(file, [
        {
          type: "assistant",
          isSidechain: false,
          timestamp: iso(),
          message: {
            id,
            role: "assistant",
            model,
            content: [{ type: "tool_use", id: `toolu_fake_${index}`, name: step.tool, input: step.input }],
            stop_reason: "tool_use",
            usage: { input_tokens: usage, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 80 * (index + 1) },
          },
        },
        {
          type: "user",
          timestamp: iso(),
          message: { role: "user", content: [{ type: "tool_result", tool_use_id: `toolu_fake_${index}`, content: "(fake output)" }] },
        },
      ]);
    },
    finish() {
      appendJsonl(file, [
        {
          type: "assistant",
          isSidechain: false,
          timestamp: iso(),
          message: {
            id: "msg_fake_final",
            role: "assistant",
            model,
            content: [{ type: "text", text: "Review written (fake)." }],
            stop_reason: "end_turn",
            usage: { input_tokens: usage + 500, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 640 },
          },
        },
      ]);
    },
  };
}

function codexWriter(threadId) {
  const home = agentHome("CODEX_HOME");
  const date = new Date(startedMs);
  const pad = (value) => String(value).padStart(2, "0");
  const day = path.join(home, "sessions", String(date.getFullYear()), pad(date.getMonth() + 1), pad(date.getDate()));
  const local = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
  const file = path.join(day, `rollout-${local}-${threadId}.jsonl`);
  let tokens = 2000;
  return {
    file,
    start() {
      appendJsonl(file, [
        {
          timestamp: iso(startedMs),
          type: "session_meta",
          payload: {
            id: threadId,
            timestamp: iso(startedMs),
            cwd,
            originator: "codex_exec",
            source: "exec",
            cli_version: "0.0.0-fake",
            git: { commit_hash: env.FAKE_HEAD || "", branch: env.FAKE_BRANCH || "" },
          },
        },
        { timestamp: iso(), type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
        { timestamp: iso(), type: "turn_context", payload: { turn_id: "turn-1", cwd, model } },
      ]);
    },
    step(index, step) {
      tokens += 1500;
      appendJsonl(file, [
        { timestamp: iso(), type: "response_item", payload: { type: "function_call", name: "shell", call_id: `call_${index}`, arguments: JSON.stringify({ command: step.codex }) } },
        { timestamp: iso(), type: "event_msg", payload: { type: "exec_command_begin", call_id: `call_${index}`, command: step.codex, cwd } },
        {
          timestamp: iso(),
          type: "event_msg",
          payload: { type: "token_count", info: { total_token_usage: { input_tokens: tokens, cached_input_tokens: 0, output_tokens: 120 * (index + 1), total_tokens: tokens + 120 * (index + 1) } } },
        },
      ]);
    },
    finish() {
      appendJsonl(file, [
        { timestamp: iso(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Review written (fake)." }] } },
        { timestamp: iso(), type: "event_msg", payload: { type: exitCode === 0 ? "task_complete" : "turn_aborted" } },
      ]);
    },
  };
}

async function main() {
  harness.register(role === "judge" ? "judge" : `${program} reviewer`);
  if (role === "judge") {
    await new Promise((resolve) => setTimeout(resolve, durationMs));
    clearTimeout(lifetime);
    process.exit(0);
  }
  const sessionId = env.FAKE_AGENT_SESSION || crypto.randomUUID();
  const writer = program === "codex" ? codexWriter(sessionId) : claudeWriter(sessionId);
  const stateFile = env.FAKE_COMMON_DIR
    ? harness.writable(path.join(harness.checkout(env.FAKE_COMMON_DIR), "entire-sessions", `${sessionId}.json`))
    : undefined;
  const state = {
    session_id: sessionId,
    cli_version: "0.13.2-fake",
    base_commit: env.FAKE_HEAD || "",
    worktree_path: cwd,
    kind: "agent_review",
    phase: "active",
    agent_type: program === "codex" ? "Codex" : "Claude Code",
    started_at: iso(startedMs),
    transcript_path: writer.file,
    model_name: model,
    owner: { pid: process.pid, start: String(startedMs / 1000), host: os.hostname(), name: program },
  };
  // Entire records a reviewer through its hooks; an "unrecorded" one has no session state.
  if (stateFile && env.FAKE_AGENT_RECORD !== "0") writeState(stateFile, state);
  writer.start();

  const steps = exitCode === 0 ? STEPS.length : 1;
  const interval = durationMs / (steps + 1);
  for (let index = 0; ; index += 1) {
    const remaining = durationMs - (Date.now() - startedMs);
    if (remaining <= 50) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(interval, 8000, remaining)));
    if (Date.now() - startedMs >= durationMs - 50) break;
    writer.step(index, STEPS[index % STEPS.length]);
  }
  writer.finish();
  if (stateFile && env.FAKE_AGENT_RECORD !== "0") writeState(stateFile, { ...state, phase: "ended", ended_at: iso() });
  clearTimeout(lifetime);
  process.exit(exitCode);
}

main().catch(() => process.exit(1));
