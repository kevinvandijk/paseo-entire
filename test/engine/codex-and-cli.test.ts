import { describe, expect, it } from "vitest";
import {
  codexConfigPath,
  codexTrustPath,
  evaluateCodexTrust,
  headerEnd,
  hookIdentifiers,
  parseTableHeader,
  readTomlTables,
  snakeCaseEvent,
} from "../../server/engine/codex-trust";
import {
  parseEntireStatusJson,
  parseEntireVersion,
  parseProfileList,
  plainStatusWarnings,
  statusWarnings,
} from "../../server/engine/entire-cli";
import {
  CHECKOUT,
  HOOKS_JSON,
  PROFILE_LIST,
  STATUS_JSON_CLEAN,
  STATUS_JSON_WARNINGS,
  STATUS_PLAIN_WARNINGS,
  codexConfig,
} from "../fixtures/entire";

describe("Codex config reading", () => {
  it("splits table headers with quoted keys", () => {
    expect(parseTableHeader('hooks.state."/tmp/a.b/.codex/hooks.json:stop:0:0"')).toEqual([
      "hooks",
      "state",
      "/tmp/a.b/.codex/hooks.json:stop:0:0",
    ]);
    expect(parseTableHeader(" projects . 'literal key' ")).toEqual(["projects", "literal key"]);
    expect(parseTableHeader('bad."unclosed')).toBeNull();
    expect(headerEnd('[projects."/tmp/a]b"] # note [local]')).toBe(20);
    expect(
      readTomlTables('[projects."/tmp/example-repo"] # note [local]\ntrust_level = "trusted"').get(
        '["projects","/tmp/example-repo"]',
      ),
    ).toEqual(new Map([["trust_level", "trusted"]]));
    expect(parseTableHeader("a..b")).toBeNull();
  });

  it("reads simple values and skips what it does not need", () => {
    const tables = readTomlTables(
      [
        'model = "model-b.1" # comment',
        "count = 3",
        "",
        "[tui]",
        "enabled = true",
        'notes = """',
        "trust_level = \"trusted\"",
        '"""',
        "list = [1, 2]",
        "[[profiles]]",
        'name = "ignored"',
        '[projects."/tmp/example-repo"]',
        "trust_level = 'trusted'",
      ].join("\n"),
    );
    expect(tables.get("[]")).toEqual(new Map<string, unknown>([["model", "model-b.1"], ["count", 3]]));
    expect(tables.get('["tui"]')).toEqual(new Map([["enabled", true]]));
    expect(tables.get('["projects","/tmp/example-repo"]')?.get("trust_level")).toBe("trusted");
  });

  it("names hook events like Codex", () => {
    expect(snakeCaseEvent("PostToolUse")).toBe("post_tool_use");
    expect(snakeCaseEvent("SessionStart")).toBe("session_start");
    expect(snakeCaseEvent("Stop")).toBe("stop");
    expect(snakeCaseEvent("UserPromptSubmit")).toBe("user_prompt_submit");
    expect(hookIdentifiers(JSON.parse(HOOKS_JSON))).toEqual([
      "session_start:0:0",
      "post_tool_use:0:0",
      "stop:0:0",
    ]);
    expect(hookIdentifiers({ hooks: { Stop: [{ hooks: [{}, {}] }, { hooks: [{}] }] } })).toEqual([
      "stop:0:0",
      "stop:0:1",
      "stop:1:0",
    ]);
    expect(hookIdentifiers("nonsense")).toEqual([]);
  });

  it("evaluates trust saved under the main checkout", () => {
    const hooksJson = JSON.parse(HOOKS_JSON);
    const all = ["session_start", "post_tool_use", "stop"];
    const worktree = "/tmp/example-wt";
    expect(
      evaluateCodexTrust({ configText: codexConfig(CHECKOUT, all), hooksJson, checkout: worktree, mainCheckout: CHECKOUT }),
    ).toEqual({ effectivePath: CHECKOUT, hasOwnEntry: false, projectTrusted: true, totalHooks: 3, savedHooks: 3 });
    expect(
      evaluateCodexTrust({ configText: codexConfig(CHECKOUT, ["stop"]), hooksJson, checkout: CHECKOUT, mainCheckout: CHECKOUT }),
    ).toMatchObject({ projectTrusted: true, savedHooks: 1 });
    expect(
      evaluateCodexTrust({ configText: codexConfig("/tmp/other-repo", all), hooksJson, checkout: CHECKOUT, mainCheckout: CHECKOUT }),
    ).toMatchObject({ projectTrusted: false, savedHooks: 0 });
  });

  it("reads a checkout's own project entry before the main checkout's", () => {
    const hooksJson = JSON.parse(HOOKS_JSON);
    const worktree = "/tmp/example-wt";
    const config = [
      codexConfig(CHECKOUT, ["session_start", "post_tool_use", "stop"]),
      `[projects."${worktree}"]`,
      'trust_level = "untrusted"',
    ].join("\n");
    expect(evaluateCodexTrust({ configText: config, hooksJson, checkout: worktree, mainCheckout: CHECKOUT })).toMatchObject({
      effectivePath: worktree,
      hasOwnEntry: true,
      projectTrusted: false,
    });
    expect(codexTrustPath(config, worktree, CHECKOUT)).toBe(worktree);
    expect(codexTrustPath(codexConfig(CHECKOUT, []), worktree, CHECKOUT)).toBe(CHECKOUT);
    expect(codexTrustPath(null, worktree, CHECKOUT)).toBe(CHECKOUT);
  });

  it("finds the config through CODEX_HOME or the home directory", () => {
    expect(codexConfigPath({ CODEX_HOME: "/tmp/codex-home" }, "/tmp/example-home")).toBe(
      "/tmp/codex-home/config.toml",
    );
    expect(codexConfigPath({}, "/tmp/example-home")).toBe("/tmp/example-home/.codex/config.toml");
  });
});

describe("Entire CLI output", () => {
  it("reads the version", () => {
    expect(parseEntireVersion("Entire CLI 0.13.2\nGo version: go1.0\n")).toBe("0.13.2");
    expect(parseEntireVersion("entire version unknown")).toBeUndefined();
  });

  it("reads status warnings from JSON", () => {
    const clean = parseEntireStatusJson(STATUS_JSON_CLEAN);
    expect(clean && statusWarnings(clean)).toEqual([]);
    const warnings = parseEntireStatusJson(STATUS_JSON_WARNINGS);
    expect(warnings && statusWarnings(warnings)).toEqual([
      "Entire's claude-code hooks are out of date.",
      "Entire's Codex hooks: out of date.",
    ]);
    expect(statusWarnings({ enabled: false })).toEqual(["Entire is not enabled in this repository."]);
    expect(parseEntireStatusJson("not json")).toBeUndefined();
  });

  it("reads status warnings from plain output", () => {
    expect(plainStatusWarnings(STATUS_PLAIN_WARNINGS)).toEqual([
      "Claude Code hooks out of date · run 'entire doctor'",
    ]);
  });

  it("reads the default profile's suffix without making it part of the name", () => {
    const output = [
      "Profiles:",
      "  solo",
      "    reviewers: claude-code · model-a",
      "  quick  (default)",
      "    reviewers: claude-code · model-a, codex · model-b.1",
    ].join("\n");
    expect(parseProfileList(output)).toEqual([
      { name: "solo", reviewerAgents: ["claude-code"] },
      { name: "quick", reviewerAgents: ["claude-code", "codex"] },
    ]);
  });

  it("lists profiles with their reviewer agents", () => {
    expect(parseProfileList(PROFILE_LIST)).toEqual([
      { name: "quick", reviewerAgents: ["claude-code", "codex"] },
      { name: "solo", reviewerAgents: ["claude-code"] },
    ]);
    expect(parseProfileList("No review profiles yet.\n")).toEqual([]);
  });
});
