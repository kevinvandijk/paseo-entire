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
  it("asks for a profile in profile mode", () => {
    expect(repoFromDraft(emptyDraft)).toEqual({ ok: false, errors: { profile: "Enter the Entire review profile to run." } });
    expect(repoFromDraft({ ...emptyDraft, profile: " quick " })).toEqual({
      ok: true,
      repo: { mode: "profile", profile: "quick", extraPath: [] },
    });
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
      profile: "",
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
      "statusCommand",
    ]);
    expect(result.errors.statusCommand).toMatch(/shell/);
    expect(repoFromDraft({ ...emptyDraft, profile: "-bad" })).toMatchObject({
      ok: false,
      errors: { profile: expect.any(String) },
    });
  });

  it("ignores the hidden field of the other mode", () => {
    // An invalid command does not block saving in profile mode, and is not saved.
    expect(
      repoFromDraft({ ...emptyDraft, mode: "profile", profile: "quick", command: "gate | tee output" }),
    ).toEqual({ ok: true, repo: { mode: "profile", profile: "quick", extraPath: [] } });
    // An invalid profile does not block saving in command mode, and is not saved.
    expect(
      repoFromDraft({ ...emptyDraft, mode: "command", profile: "-bad", command: "scripts/review-gate run" }),
    ).toEqual({
      ok: true,
      repo: { mode: "command", command: ["scripts/review-gate", "run"], extraPath: [] },
    });
  });

  it("drops the other mode's stored value on save", () => {
    const repo = repoSettingsSchema.parse({ mode: "command", profile: "quick", command: ["gate"] });
    expect(repoFromDraft(draftFromRepo(repo))).toEqual({
      ok: true,
      repo: { mode: "command", command: ["gate"], extraPath: [] },
    });
  });

  it("round-trips stored settings through a draft", () => {
    const repo = repoSettingsSchema.parse({
      mode: "command",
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
