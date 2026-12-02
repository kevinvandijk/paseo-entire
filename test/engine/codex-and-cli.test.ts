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
import { codexHooksNotice, sameHooksContent } from "../../server/engine/codex-hooks";
import {
  agentKey,
  isCodexHooksLine,
  mergeStatusWarnings,
  parseEntireStatusJson,
  parseEntireVersion,
  parseProfileList,
  plainStatusWarnings,
  statusWarnings,
} from "../../server/engine/entire-cli";
import {
  CHECKOUT,
  CODEX_HOOKS_WORKTREE,
  HOOKS_JSON,
  PROFILE_LIST,
  STATUS_JSON_CLEAN,
  STATUS_JSON_WARNINGS,
  STATUS_PLAIN_WARNINGS,
  WORKTREE,
  codexConfig,
  statusJsonWithCodexHooks,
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

  it("counts only the approvals of the hooks file Codex runs, when it is known", () => {
    const hooksJson = JSON.parse(HOOKS_JSON);
    const all = ["session_start", "post_tool_use", "stop"];
    const worktree = "/tmp/example-wt";
    const config = [codexConfig(worktree, all, false), `[projects."${CHECKOUT}"]`, 'trust_level = "trusted"'].join("\n");
    const options = { configText: config, hooksJson, checkout: worktree, mainCheckout: CHECKOUT };
    expect(evaluateCodexTrust(options)).toMatchObject({ projectTrusted: true, savedHooks: 3 });
    expect(evaluateCodexTrust({ ...options, hooksFile: `${CHECKOUT}/.codex/hooks.json` })).toMatchObject({ savedHooks: 0 });
    expect(evaluateCodexTrust({ ...options, hooksFile: `${worktree}/.codex/hooks.json` })).toMatchObject({ savedHooks: 3 });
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
    // The Codex hooks state becomes its own check item (codex-hooks.ts).
    const warnings = parseEntireStatusJson(STATUS_JSON_WARNINGS);
    expect(warnings && statusWarnings(warnings)).toEqual(["Entire's claude-code hooks are out of date."]);
    expect(statusWarnings({ enabled: false })).toEqual(["Entire is not enabled in this repository."]);
    expect(parseEntireStatusJson("not json")).toBeUndefined();
  });

  it("reads status warnings from plain output", () => {
    expect(plainStatusWarnings(STATUS_PLAIN_WARNINGS)).toEqual([
      "Claude Code hooks out of date · run 'entire doctor'",
    ]);
  });

  it("merges plain and JSON warnings, one per problem", () => {
    const status = { enabled: false, hooks_outdated: ["claude-code", "codex"] };
    expect(mergeStatusWarnings(["Claude Code hooks out of date · run 'entire doctor'"], status)).toEqual([
      "Claude Code hooks out of date · run 'entire doctor'",
      "Entire is not enabled in this repository.",
      "Entire's codex hooks are out of date.",
    ]);
    expect(
      mergeStatusWarnings(["Codex hooks out of date · run 'entire doctor'", "Something else"], status, { skipOutdatedAgents: ["codex"] }),
    ).toEqual(["Something else", "Entire is not enabled in this repository.", "Entire's claude-code hooks are out of date."]);
    expect(mergeStatusWarnings(["Repository not set up"], { enabled: false })).toEqual(["Repository not set up"]);
    expect(mergeStatusWarnings(["A line"], undefined)).toEqual(["A line"]);
    expect(agentKey("Claude Code")).toBe(agentKey("claude-code"));
  });

  it("reads the Codex hooks object and tells Entire's Codex hooks lines apart", () => {
    expect(parseEntireStatusJson(statusJsonWithCodexHooks(CODEX_HOOKS_WORKTREE))?.codex_hooks).toEqual(CODEX_HOOKS_WORKTREE);
    // A field with an unexpected type costs only that field, never the rest of the status.
    const odd = parseEntireStatusJson(JSON.stringify({ enabled: false, codex_hooks: { state: 1 } }));
    expect(odd).toMatchObject({ enabled: false });
    expect(odd?.codex_hooks?.state).toBeUndefined();
    const changed = parseEntireStatusJson(
      JSON.stringify({ enabled: true, codex_hooks: { state: "something_new", missing_hooks: "SessionEnd", discovered_path: 7 } }),
    );
    expect(changed?.codex_hooks).toMatchObject({ state: "something_new" });
    expect(changed?.codex_hooks?.missing_hooks).toBeUndefined();
    expect(changed?.codex_hooks?.discovered_path).toBeUndefined();
    expect(parseEntireStatusJson(JSON.stringify({ enabled: true, codex_hooks: "broken" }))).toMatchObject({ enabled: true });
    expect(isCodexHooksLine("Codex hook discovery unresolved · run 'entire doctor'")).toBe(true);
    expect(isCodexHooksLine("2 Codex hook(s) need approval · open /hooks")).toBe(true);
    expect(isCodexHooksLine("Codex hooks out of date · run 'entire doctor'")).toBe(false);
    expect(isCodexHooksLine("Claude Code hooks out of date · run 'entire doctor'")).toBe(false);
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

describe("Codex hooks states", () => {
  const MAIN_HOOKS = `${CHECKOUT}/.codex/hooks.json`;
  const WORKTREE_HOOKS = `${WORKTREE}/.codex/hooks.json`;
  const notice = (codexHooks: Record<string, unknown>, files: Record<string, string> = {}) =>
    codexHooksNotice(
      { worktree_path: WORKTREE_HOOKS, discovered_path: MAIN_HOOKS, ...codexHooks },
      { readFile: async (file) => files[file] ?? null, trustCommand: `cd '${CHECKOUT}' && codex` },
    );

  it("compares hooks as JSON, or as text when a file is not JSON", () => {
    expect(sameHooksContent('{"a":1,"b":[1,2]}', '{ "b": [1, 2], "a": 1 }')).toBe(true);
    expect(sameHooksContent('{"b":[1,2]}', '{"b":[2,1]}')).toBe(false);
    expect(sameHooksContent('{"a":null}', "{}")).toBe(false);
    expect(sameHooksContent("{ nope", "{ nope")).toBe(true);
    expect(sameHooksContent("{ nope", "{ nope }")).toBe(false);
    expect(sameHooksContent("{}", "{ nope")).toBe(false);
  });

  it("gives every known problem state plain wording", async () => {
    const states = [
      "inactive_in_worktree",
      "malformed_worktree",
      "unavailable_worktree",
      "malformed_discovered",
      "unavailable_discovered",
      "project_layer_missing",
      "discovery_unresolved",
      "out_of_date",
    ];
    const results = await Promise.all(states.map((state) => notice({ state })));
    expect(results.map((result) => [result?.level, result?.title])).toEqual([
      ["warning", "Entire's Codex hooks are not active in this worktree"],
      ["warning", "This checkout's Codex hooks file is not valid"],
      ["warning", "Could not read this checkout's Codex hooks file"],
      ["warning", "The hooks file Codex loads is not valid"],
      ["warning", "Could not read the hooks file Codex loads"],
      ["warning", "This worktree has no .codex folder"],
      ["warning", "Entire cannot tell which hooks file Codex loads here"],
      ["warning", "Entire's Codex hooks are out of date"],
    ]);
    for (const result of results) {
      expect(result?.command).toBe("entire doctor");
      expect(result?.detail).not.toMatch(/_/);
    }
  });

  it("puts Entire's reason in one bounded clause", async () => {
    const unresolved = await notice({
      state: "discovery_unresolved",
      error: "Codex hook discovery is unresolved: Git layout could not be resolved: no gitdir\nsecond line",
    });
    expect(unresolved?.detail).toBe(
      "Entire could not work it out for this checkout (Git layout could not be resolved: no gitdir). Codex reviewers may run without Entire recording them. Run entire doctor for details.",
    );
    const malformed = await notice({ state: "malformed_discovered", error: "x".repeat(400) });
    expect(malformed?.detail).toContain(`(${"x".repeat(299)}…)`);
  });

  it("says nothing for healthy states and leaves approvals to the trust check", async () => {
    for (const state of ["ok", "up_to_date", "current", "installed", "not_applicable", "trust_review_needed"]) {
      expect(await notice({ state })).toBeUndefined();
    }
    expect(await notice({})).toBeUndefined();
  });

  it("lists at most five missing hooks", async () => {
    const result = await notice({ state: "out_of_date", missing_hooks: ["A", "B", "C", "D", "E", "F", "G"] });
    expect(result?.detail).toContain(`missing from ${MAIN_HOOKS} (A, B, C, D, E, 2 more)`);
  });

  it("compares a worktree's hooks with the file Codex runs", async () => {
    const state = "worktree_path_not_discovered";
    expect(await notice({ state }, { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: HOOKS_JSON })).toBeUndefined();
    expect(await notice({ state }, { [MAIN_HOOKS]: HOOKS_JSON, [WORKTREE_HOOKS]: "{}" })).toMatchObject({
      id: "codex-hooks-worktree",
      level: "warning",
      command: `cd '${CHECKOUT}' && codex`,
    });
    expect(await notice({ state, discovered_path: "relative/hooks.json" }, { [WORKTREE_HOOKS]: HOOKS_JSON })).toMatchObject({
      level: "info",
      detail: `Codex runs another hooks file than ${WORKTREE_HOOKS}, and Entire did not name it, so Entire Reviews cannot compare the two.`,
    });
  });
});
