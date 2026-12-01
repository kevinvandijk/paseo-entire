import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeActivityFs } from "../../server/activity/fs";
import { CheckoutMatcher, compareModels } from "../../server/activity/link";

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
    expect(compareModels("codex", "gpt-5.1-codex")).toBe(-1);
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
