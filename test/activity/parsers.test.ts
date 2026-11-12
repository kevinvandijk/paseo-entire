import { describe, expect, it } from "vitest";
import { ClaudeTranscriptParser, encodeClaudeProjectName } from "../../server/activity/claude";
import { CodexRolloutParser, codexDayDirectory, parseRolloutName } from "../../server/activity/codex";
import {
  SUMMARY_MAX_LENGTH,
  oneLine,
  shortPath,
  summarizeClaudeTool,
  summarizeCodexCall,
  summarizeCodexCommand,
} from "../../server/activity/summary";
import {
  RUN_START,
  at,
  claudeAssistant,
  claudeStart,
  claudeToolResult,
  codexEvent,
  codexItem,
  codexStart,
  codexTokens,
} from "./fixtures";

const CHECKOUT = "/tmp/example-repo";

function feed(parser: { consume(record: unknown, fallback: number): void }, records: unknown[]) {
  for (const record of records) parser.consume(record, RUN_START);
}

describe("summaries", () => {
  it("keeps one line and caps its length", () => {
    expect(oneLine("first line\nsecond line")).toBe("first line");
    expect(oneLine("  spaced   out  ")).toBe("spaced out");
    const long = oneLine("z".repeat(500));
    expect(Array.from(long)).toHaveLength(SUMMARY_MAX_LENGTH);
    expect(long.endsWith("…")).toBe(true);
  });

  it("shows paths relative to the checkout", () => {
    expect(shortPath("/tmp/example-repo/src/index.ts", CHECKOUT)).toBe("src/index.ts");
    expect(shortPath("/tmp/example-repo", CHECKOUT)).toBe(".");
    expect(shortPath("/opt/elsewhere/deep/file.ts", CHECKOUT)).toBe("…/deep/file.ts");
    expect(shortPath("relative/file.ts", CHECKOUT)).toBe("relative/file.ts");
  });

  it("names Claude tools with a short target and no contents", () => {
    expect(summarizeClaudeTool("Read", { file_path: "/tmp/example-repo/src/index.ts" }, CHECKOUT)).toBe(
      "Read src/index.ts",
    );
    expect(
      summarizeClaudeTool("Write", { file_path: "/tmp/example-repo/a.ts", content: "SECRET CONTENT" }, CHECKOUT),
    ).toBe("Write a.ts");
    expect(
      summarizeClaudeTool("Bash", { command: "cat > notes.txt <<'EOF'\nSECRET CONTENT\nEOF" }, CHECKOUT),
    ).toBe("Bash: cat > notes.txt <<'EOF'");
    expect(summarizeClaudeTool("Grep", { pattern: "TODO", path: "/tmp/example-repo/src" }, CHECKOUT)).toBe(
      'Grep "TODO" in src',
    );
    expect(summarizeClaudeTool("WebFetch", { url: "https://example.com/a?b=c", prompt: "SECRET" }, CHECKOUT)).toBe(
      "WebFetch example.com",
    );
    expect(summarizeClaudeTool("mcp__example__lookup", { query: "SECRET" }, CHECKOUT)).toBe("example: lookup");
    expect(summarizeClaudeTool("SomethingNew", { anything: "SECRET" }, CHECKOUT)).toBe("SomethingNew");
  });

  it("names Codex commands from Codex's own parse of them", () => {
    const read = { command: ["/bin/zsh", "-lc", "sed -n 1,80p src/index.ts"], parsed_cmd: [{ type: "read", cmd: "sed", name: "index.ts", path: "src/index.ts" }] };
    expect(summarizeCodexCommand(read, CHECKOUT)).toBe("Read src/index.ts");
    const several = { parsed_cmd: [{ type: "read", path: "a.ts" }, { type: "read", path: "b.ts" }] };
    expect(summarizeCodexCommand(several, CHECKOUT)).toBe("Read a.ts (+1)");
    const search = { parsed_cmd: [{ type: "search", query: "TODO", path: "src" }] };
    expect(summarizeCodexCommand(search, CHECKOUT)).toBe('Search "TODO" in src');
    const unknown = { command: ["/bin/zsh", "-lc", "npm test\necho SECRET"], parsed_cmd: [{ type: "unknown", cmd: "npm test" }] };
    expect(summarizeCodexCommand(unknown, CHECKOUT)).toBe("Shell: npm test");
  });

  it("names Codex tool calls", () => {
    expect(
      summarizeCodexCall({ type: "function_call", name: "shell", arguments: JSON.stringify({ command: ["bash", "-lc", "git status"] }) }),
    ).toBe("Shell: git status");
    expect(summarizeCodexCall({ type: "function_call", name: "exec_command", arguments: '{"cmd":"ls"}' })).toBe("Shell: ls");
    expect(summarizeCodexCall({ type: "custom_tool_call", name: "exec", input: "SECRET CODE" })).toBe("Running commands");
    expect(summarizeCodexCall({ type: "custom_tool_call", name: "apply_patch", input: "SECRET PATCH" })).toBe("Editing files");
    expect(summarizeCodexCall({ type: "function_call", name: "lookup", arguments: "{}" })).toBe("Tool: lookup");
    expect(summarizeCodexCall({ type: "function_call", name: "shell", arguments: "not json" })).toBe("Shell");
  });
});

describe("ClaudeTranscriptParser", () => {
  const start = claudeStart({ sessionId: "claude-session-1", cwd: CHECKOUT, offsetMs: 100 });

  it("follows a review turn by turn", () => {
    const parser = new ClaudeTranscriptParser(CHECKOUT);
    feed(parser, start);
    expect(parser.snapshot()).toMatchObject({ recognized: true, summary: "Starting", turns: 0, toolCalls: 0, ended: false });

    feed(parser, [
      claudeAssistant({ id: "msg-1", offsetMs: 1_000, blocks: [{ type: "thinking", thinking: "SECRET THOUGHT" }], stop: "tool_use", usage: { input: 10, cacheRead: 90, output: 5 } }),
    ]);
    expect(parser.snapshot().summary).toBe("Thinking");

    // One response written as several records: counted once.
    feed(parser, [
      claudeAssistant({
        id: "msg-1",
        offsetMs: 1_100,
        blocks: [{ type: "tool_use", id: "tool-1", name: "Read", input: { file_path: `${CHECKOUT}/src/index.ts` } }],
        stop: "tool_use",
        usage: { input: 10, cacheRead: 90, output: 5 },
      }),
      claudeToolResult("tool-1", 1_200),
    ]);
    expect(parser.snapshot()).toMatchObject({
      summary: "Read src/index.ts",
      updatedAtMs: RUN_START + 1_100,
      turns: 1,
      toolCalls: 1,
      inputTokens: 100,
      outputTokens: 5,
    });

    feed(parser, [
      claudeAssistant({ id: "msg-2", offsetMs: 2_000, blocks: [{ type: "text", text: "Let me run the tests." }], stop: "tool_use" }),
      claudeAssistant({
        id: "msg-2",
        offsetMs: 2_000,
        blocks: [{ type: "tool_use", id: "tool-2", name: "Bash", input: { command: "npm test" } }],
        stop: "tool_use",
        usage: { input: 20, cacheRead: 100, output: 7 },
      }),
    ]);
    expect(parser.snapshot()).toMatchObject({ summary: "Bash: npm test", turns: 2, toolCalls: 2, inputTokens: 220, outputTokens: 12 });

    feed(parser, [
      claudeToolResult("tool-2", 3_000),
      claudeAssistant({ id: "msg-3", offsetMs: 4_000, blocks: [{ type: "text", text: "SECRET VERDICT" }], stop: "end_turn", usage: { input: 30, output: 40 } }),
      { type: "system", subtype: "stop_hook_summary", timestamp: at(4_100) },
    ]);
    const done = parser.snapshot();
    expect(done).toMatchObject({ summary: "Writing review", turns: 3, ended: true, endedAtMs: RUN_START + 4_000, model: "claude-model-a" });
    expect(JSON.stringify(done)).not.toMatch(/SECRET|MUST NOT SHOW/);
  });

  it("ignores unknown and bookkeeping records", () => {
    const parser = new ClaudeTranscriptParser(CHECKOUT);
    feed(parser, [{ type: "cost-state" }, { type: "brand-new-record", message: "x" }, "a string", null, 42]);
    expect(parser.snapshot()).toMatchObject({ recognized: false, turns: 0, toolCalls: 0 });
  });

  it("starts another turn when a new prompt follows the end of one", () => {
    const parser = new ClaudeTranscriptParser(CHECKOUT);
    feed(parser, [
      ...start,
      claudeAssistant({ id: "msg-1", offsetMs: 1_000, blocks: [{ type: "text", text: "x" }], stop: "end_turn" }),
    ]);
    expect(parser.snapshot().ended).toBe(true);
    feed(parser, [{ type: "user", timestamp: at(2_000), message: { role: "user", content: "Stop hook feedback" } }]);
    expect(parser.snapshot().ended).toBe(false);
  });

  it("does not count synthetic messages as model responses", () => {
    const parser = new ClaudeTranscriptParser(CHECKOUT);
    feed(parser, [claudeAssistant({ id: "msg-x", offsetMs: 1_000, model: "<synthetic>", blocks: [{ type: "text", text: "API error" }], stop: "end_turn" })]);
    expect(parser.snapshot()).toMatchObject({ turns: 0, ended: false, model: undefined });
  });

  it("encodes project folder names like Claude Code", () => {
    expect(encodeClaudeProjectName("/tmp/example-repo/.worktrees/a_b")).toBe("-tmp-example-repo--worktrees-a-b");
  });
});

describe("CodexRolloutParser", () => {
  it("follows a review from session start to completion", () => {
    const parser = new CodexRolloutParser(CHECKOUT);
    feed(parser, codexStart({ threadId: "thread-1", cwd: CHECKOUT, offsetMs: 1_000, model: "codex-model-b" }));
    expect(parser.snapshot()).toMatchObject({ recognized: true, summary: "Starting", model: "codex-model-b", turns: 0 });

    feed(parser, [
      { timestamp: at(1_200), type: "world_state", payload: { full: true } },
      codexItem(1_500, { type: "reasoning", summary: [], encrypted_content: "SECRET" }),
    ]);
    expect(parser.snapshot().summary).toBe("Thinking");

    feed(parser, [
      codexItem(2_000, { type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: "SECRET" }] }),
      codexItem(2_100, { type: "custom_tool_call", name: "exec", call_id: "call-1", input: "SECRET CODE" }),
      codexTokens(2_100, 1_000, 50),
      codexTokens(2_150, 1_000, 50),
    ]);
    expect(parser.snapshot()).toMatchObject({ summary: "Running commands", toolCalls: 1, turns: 1, inputTokens: 1_000, outputTokens: 50 });

    feed(parser, [
      codexEvent(2_500, {
        type: "item_completed",
        item: {
          type: "CommandExecution",
          command: ["/bin/zsh", "-lc", "sed -n 1,40p src/index.ts"],
          parsed_cmd: [{ type: "read", cmd: "sed -n 1,40p src/index.ts", name: "index.ts", path: "src/index.ts" }],
          aggregated_output: "FILE CONTENTS THAT MUST NOT SHOW",
        },
      }),
      { type: "response_item", timestamp: at(2_600), payload: { type: "custom_tool_call_output", output: "SECRET" } },
    ]);
    expect(parser.snapshot().summary).toBe("Read src/index.ts");

    feed(parser, [
      codexTokens(3_000, 2_500, 120),
      codexItem(3_100, { type: "message", role: "assistant", phase: "final_answer", content: [{ type: "output_text", text: "SECRET VERDICT" }] }),
    ]);
    expect(parser.snapshot()).toMatchObject({ summary: "Writing review", turns: 2, inputTokens: 2_500, outputTokens: 120, ended: false });

    feed(parser, [codexEvent(3_500, { type: "task_complete", duration_ms: 2_500, last_agent_message: "SECRET VERDICT" })]);
    const done = parser.snapshot();
    expect(done).toMatchObject({ summary: "Done", ended: true, endedAtMs: RUN_START + 3_500 });
    expect(JSON.stringify(done)).not.toMatch(/SECRET|MUST NOT SHOW/);
  });

  it("does not recognize records without the rollout envelope", () => {
    const parser = new CodexRolloutParser(CHECKOUT);
    feed(parser, [{ id: "x", instructions: "y" }, { type: "message", role: "assistant" }]);
    expect(parser.snapshot().recognized).toBe(false);
  });

  it("marks an aborted turn as stopped", () => {
    const parser = new CodexRolloutParser(CHECKOUT);
    feed(parser, [...codexStart({ threadId: "t", cwd: CHECKOUT, offsetMs: 0 }), codexEvent(500, { type: "turn_aborted", reason: "interrupted" })]);
    expect(parser.snapshot()).toMatchObject({ summary: "Stopped", ended: true });
  });

  it("reads rollout file names and day directories in local time", () => {
    const local = new Date(2026, 2, 4, 9, 5, 7);
    const parsed = parseRolloutName("rollout-2026-03-04T09-05-07-0000aaaa-1111-2222-3333-444455556666.jsonl");
    expect(parsed).toEqual({ startedAtMs: local.getTime(), threadId: "0000aaaa-1111-2222-3333-444455556666" });
    expect(parseRolloutName("notes.jsonl")).toBeUndefined();
    expect(codexDayDirectory("/tmp/example-home/.codex", local.getTime())).toBe("/tmp/example-home/.codex/sessions/2026/03/04");
  });
});
