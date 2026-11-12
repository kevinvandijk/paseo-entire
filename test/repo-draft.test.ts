import { describe, expect, it } from "vitest";
import {
  type RepoDraft,
  describeReviewCommand,
  draftFromRepo,
  repoFromDraft,
} from "../client/repo-draft";
import { repoSettingsSchema } from "../shared/settings";

const emptyDraft: RepoDraft = {
  mode: "profile",
  profile: "",
  command: "",
  statusCommand: "",
  markerFile: "",
  extraPath: "",
};

describe("repository drafts", () => {
  it("turns an empty draft into default settings", () => {
    expect(repoFromDraft(emptyDraft)).toEqual({ ok: true, repo: { mode: "profile", extraPath: [] } });
  });

  it("parses typed commands and PATH lists", () => {
    const result = repoFromDraft({
      mode: "command",
      profile: "",
      command: " scripts/review-gate run --note 'two words' ",
      statusCommand: "scripts/review-gate status --json",
      markerFile: " review-gate/round.lock ",
      extraPath: "/opt/tools/bin: /tmp/example-home/.bun/bin :",
    });
    expect(result).toEqual({
      ok: true,
      repo: {
        mode: "command",
        command: ["scripts/review-gate", "run", "--note", "two words"],
        statusCommand: ["scripts/review-gate", "status", "--json"],
        markerFile: "review-gate/round.lock",
        extraPath: ["/opt/tools/bin", "/tmp/example-home/.bun/bin"],
      },
    });
  });

  it("reports one message per field", () => {
    const result = repoFromDraft({
      mode: "command",
      profile: "-bad",
      command: "",
      statusCommand: "gate status | jq .",
      markerFile: "../outside",
      extraPath: "relative/bin",
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual([
      "command",
      "extraPath",
      "markerFile",
      "profile",
      "statusCommand",
    ]);
    expect(result.errors.statusCommand).toMatch(/shell/);
  });

  it("round-trips stored settings through a draft", () => {
    const repo = repoSettingsSchema.parse({
      mode: "command",
      profile: "quick",
      command: ["/tmp/example-repo/scripts/review-gate", "run", "it's", ""],
      statusCommand: ["gate", "status"],
      markerFile: "review-gate/round.lock",
      extraPath: ["/opt/tools/bin", "/usr/local/bin"],
    });
    expect(repoFromDraft(draftFromRepo(repo))).toEqual({ ok: true, repo });
  });

  it("describes what a review runs", () => {
    expect(describeReviewCommand(repoSettingsSchema.parse({ profile: "quick" }))).toBe(
      "entire review --profile quick",
    );
    expect(
      describeReviewCommand(
        repoSettingsSchema.parse({ mode: "command", command: ["scripts/review-gate", "run", "a b"] }),
      ),
    ).toBe("scripts/review-gate run 'a b'");
  });
});
