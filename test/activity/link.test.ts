import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeActivityFs } from "../../server/activity/fs";
import { CheckoutMatcher, ENTIRE_START_WINDOW, assignByStartTime, compareModels } from "../../server/activity/link";

describe("compareModels", () => {
  it("matches the same model, its dated releases and Claude Code's family aliases", () => {
    expect(compareModels("gpt-5.1-codex", "gpt-5.1-codex")).toBe(1);
    expect(compareModels("GPT-5.1-Codex", "gpt-5.1-codex")).toBe(1);
    expect(compareModels("claude-opus-4-1", "claude-opus-4-1-20250805")).toBe(1);
    expect(compareModels("o3-2025-04-16", "o3")).toBe(1);
    expect(compareModels("opus", "claude-opus-4-1")).toBe(1);
    expect(compareModels("claude-sonnet-4-5-20250929", "sonnet")).toBe(1);
    expect(compareModels("sonnet[1m]", "claude-sonnet-4-5")).toBe(1);
    expect(compareModels(undefined, "gpt-5.1-codex")).toBe(0);
    expect(compareModels("gpt-5.1-codex", undefined)).toBe(0);
  });

  it("tells a model apart from a longer one whose name contains it", () => {
    expect(compareModels("gpt-5.1-codex", "gpt-5.1-codex-mini")).toBe(-1);
    expect(compareModels("gpt-5.1-codex-max", "gpt-5.1-codex")).toBe(-1);
    expect(compareModels("claude-opus-4", "claude-opus-4-1")).toBe(-1);
    expect(compareModels("opus", "claude-sonnet-4-5")).toBe(-1);
    expect(compareModels("opus", "sonnet")).toBe(-1);
  });

  it("matches a -latest name and the dated releases it can stand for", () => {
    expect(compareModels("claude-3-5-sonnet-latest", "claude-3-5-sonnet-20241022")).toBe(1);
    expect(compareModels("claude-3-5-sonnet-20240620", "claude-3-5-sonnet-latest")).toBe(1);
    expect(compareModels("claude-3-5-sonnet-latest", "claude-3-5-sonnet")).toBe(1);
    // Two release dates are two models; another model's release is never it.
    expect(compareModels("claude-3-5-sonnet-20240620", "claude-3-5-sonnet-20241022")).toBe(-1);
    expect(compareModels("claude-3-5-sonnet-latest", "claude-3-7-sonnet-20250219")).toBe(-1);
  });

  it("leaves aliases it cannot resolve unknown, so they never rule a session out", () => {
    // `opusplan` runs Opus while planning and Sonnet otherwise.
    expect(compareModels("opusplan", "claude-opus-4-1-20250805")).toBe(0);
    expect(compareModels("opusplan", "claude-sonnet-4-5-20250929")).toBe(0);
    expect(compareModels("claude-sonnet-4-5", "default")).toBe(0);
    expect(compareModels("codex", "gpt-5.1-codex")).toBe(0);
    expect(compareModels("opus", "gpt-5.1-codex")).toBe(0);
    expect(compareModels("opusplan", "opusplan")).toBe(1);
    expect(compareModels("haiku", "claude-3-5-haiku-20241022")).toBe(1);
  });
});

describe("assignByStartTime with unknown models", () => {
  const reviewer = (key: string, startedAtMs: number, model: string) => ({ key, agent: "claude-code", startedAtMs, model });
  const session = (id: string, startedAtMs: number, model: string) => ({ id, agent: "claude-code", startedAtMs, model });

  it("pairs reviewers whose model is an alias by start time alone", () => {
    const assigned = assignByStartTime(
      [reviewer("a", 0, "opusplan"), reviewer("b", 3_000, "opusplan")],
      [session("s2", 3_200, "claude-opus-4-1-20250805"), session("s1", 300, "claude-sonnet-4-5-20250929")],
      ENTIRE_START_WINDOW,
    );
    expect(Object.fromEntries(assigned)).toEqual({ a: "s1", b: "s2" });
  });

  it("lets a known model decide, and the alias take what is left", () => {
    const assigned = assignByStartTime(
      [reviewer("alias", 0, "opusplan"), reviewer("opus", 0, "claude-opus-4-1")],
      [session("sonnet-session", 300, "claude-sonnet-4-5-20250929"), session("opus-session", 400, "claude-opus-4-1-20250805")],
      ENTIRE_START_WINDOW,
    );
    expect(Object.fromEntries(assigned)).toEqual({ alias: "sonnet-session", opus: "opus-session" });
  });

  it("gives each reviewer the session of its model before an alias reviewer takes what is closer", () => {
    // By start time alone, `default` would take the Opus session and leave the Opus reviewer out.
    const assigned = assignByStartTime(
      [reviewer("opus", 0, "claude-opus-4-1"), reviewer("sonnet", 1_000, "claude-sonnet-4-5"), reviewer("default", 2_000, "default")],
      [
        session("opus-session", 2_100, "claude-opus-4-1-20250805"),
        session("sonnet-session", 1_100, "claude-sonnet-4-5-20250929"),
        session("haiku-session", 3_200, "claude-3-5-haiku-20241022"),
      ],
      ENTIRE_START_WINDOW,
    );
    expect(Object.fromEntries(assigned)).toEqual({ opus: "opus-session", sonnet: "sonnet-session", default: "haiku-session" });
  });

  it("leaves alias reviewers unpaired when start times cannot tell them apart", () => {
    const assigned = assignByStartTime(
      [reviewer("a", 0, "opusplan"), reviewer("b", 100, "opusplan")],
      [session("s1", 300, "claude-sonnet-4-5-20250929"), session("s2", 350, "claude-sonnet-4-5-20250929")],
      ENTIRE_START_WINDOW,
    );
    expect(assigned.size).toBe(0);
  });
});

describe("CheckoutMatcher", () => {
  let root: string;
  let checkout: string;
  let alias: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(path.join(tmpdir(), "activity-link-")));
    checkout = path.join(root, "example-repo");
    alias = path.join(root, "example-alias");
    mkdirSync(checkout);
    symlinkSync(checkout, alias);
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function flakyRealpath(target: () => string) {
    let failures = 1;
    return {
      ...nodeActivityFs,
      realpath: async (filePath: string) => {
        if (filePath === target() && failures > 0) {
          failures -= 1;
          return undefined;
        }
        return nodeActivityFs.realpath(filePath);
      },
    };
  }

  it("resolves a path again after it could not be resolved", async () => {
    const matcher = new CheckoutMatcher(flakyRealpath(() => alias), checkout);
    expect(await matcher.matches(alias)).toBe(false);
    expect(await matcher.matches(alias)).toBe(true);
  });

  it("resolves the checkout again after it could not be resolved", async () => {
    // Given as the symlink; another program records the real path.
    const matcher = new CheckoutMatcher(flakyRealpath(() => alias), alias);
    expect(await matcher.matches(checkout)).toBe(false);
    expect(await matcher.matches(checkout)).toBe(true);
    expect(await matcher.paths()).toEqual([alias, checkout]);
  });
});
