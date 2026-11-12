import { describe, expect, it } from "vitest";
import {
  baseReviewArgv,
  entireSettings,
  entireSettingsSchema,
  repoSettingsFor,
  repoSettingsSchema,
} from "../shared/settings";

const REPO = "/tmp/example-repo";

function issuesOf(value: unknown): string[] {
  const result = entireSettingsSchema.safeParse(value);
  if (result.success) throw new Error("Expected the settings to be rejected");
  return result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`);
}

describe("settings definition", () => {
  it("is a host-scoped, versioned document", () => {
    expect(entireSettings.id).toBe("repos");
    expect(entireSettings.scope).toBe("host");
    expect(entireSettings.version).toBe(1);
  });

  it("parses an empty document to defaults", () => {
    expect(entireSettingsSchema.parse({})).toEqual({ repos: {} });
  });

  it("fills repository defaults", () => {
    expect(entireSettingsSchema.parse({ repos: { [REPO]: {} } })).toEqual({
      repos: { [REPO]: { mode: "profile", extraPath: [] } },
    });
  });

  it("keeps a complete repository entry", () => {
    const repo = {
      mode: "command",
      profile: "quick",
      command: ["scripts/review-gate", "run"],
      statusCommand: ["scripts/review-gate", "status", "--json"],
      markerFile: "review-gate/round.lock",
      extraPath: ["/opt/tools/bin", "/tmp/example-home/.bun/bin"],
    } as const;
    expect(entireSettingsSchema.parse({ repos: { [REPO]: repo } })).toEqual({
      repos: { [REPO]: repo },
    });
  });

  it("survives a JSON round trip", () => {
    const parsed = entireSettingsSchema.parse({
      repos: { [REPO]: { mode: "command", command: ["gate", "two words", ""] } },
    });
    expect(entireSettingsSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });
});

describe("settings validation", () => {
  it("requires absolute repository keys", () => {
    expect(issuesOf({ repos: { "example-repo": {} } })[0]).toMatch(/^repos\.example-repo/);
    expect(entireSettingsSchema.safeParse({ repos: { "C:\\work\\example-repo": {} } }).success).toBe(
      true,
    );
  });

  it("requires a command in command mode", () => {
    expect(issuesOf({ repos: { [REPO]: { mode: "command" } } })).toEqual([
      `repos.${REPO}.command: Enter the command to run, or switch to an Entire profile.`,
    ]);
  });

  it("rejects unknown modes", () => {
    expect(issuesOf({ repos: { [REPO]: { mode: "shell" } } })[0]).toMatch(/mode/);
  });

  it.each(["-x", "--profile", "two words", "a/b", "", "quick;rm"])(
    "rejects the profile name %j",
    (profile) => {
      expect(repoSettingsSchema.safeParse({ profile }).success).toBe(false);
    },
  );

  it("accepts ordinary profile names", () => {
    for (const profile of ["default", "review-gate", "Quick_2", "v1.2"]) {
      expect(repoSettingsSchema.parse({ profile }).profile).toBe(profile);
    }
  });

  it("validates commands as argv", () => {
    expect(repoSettingsSchema.safeParse({ mode: "command", command: [] }).success).toBe(false);
    expect(repoSettingsSchema.safeParse({ mode: "command", command: [""] }).success).toBe(false);
    expect(repoSettingsSchema.safeParse({ mode: "command", command: ["  "] }).success).toBe(false);
    expect(repoSettingsSchema.safeParse({ mode: "command", command: ["gate", "a\nb"] }).success).toBe(
      false,
    );
    expect(repoSettingsSchema.safeParse({ mode: "command", command: ["gate", "a\0"] }).success).toBe(
      false,
    );
    expect(repoSettingsSchema.safeParse({ mode: "command", command: "gate run" }).success).toBe(false);
    expect(repoSettingsSchema.safeParse({ statusCommand: ["gate", ""] }).success).toBe(true);
  });

  it.each(["/tmp/example-repo/.git/lock", "~/lock", "../lock", "a/../../lock", ".", "", "C:\\lock"])(
    "rejects the marker file %j",
    (markerFile) => {
      expect(repoSettingsSchema.safeParse({ markerFile }).success).toBe(false);
    },
  );

  it("accepts marker files inside the git directory", () => {
    expect(repoSettingsSchema.parse({ markerFile: " review-gate/round.lock " }).markerFile).toBe(
      "review-gate/round.lock",
    );
    expect(repoSettingsSchema.parse({ markerFile: "./round.lock" }).markerFile).toBe("./round.lock");
  });

  it.each(["bin", "~/bin", "/opt/a:/opt/b", ""])("rejects the PATH entry %j", (entry) => {
    expect(repoSettingsSchema.safeParse({ extraPath: [entry] }).success).toBe(false);
  });
});

describe("repoSettingsFor", () => {
  const settings = entireSettingsSchema.parse({ repos: { [REPO]: { profile: "quick" } } });

  it("finds a configured repository", () => {
    expect(repoSettingsFor(settings, REPO)?.profile).toBe("quick");
  });

  it("ignores other keys, including inherited ones", () => {
    expect(repoSettingsFor(settings, "/tmp/other-repo")).toBeUndefined();
    expect(repoSettingsFor(settings, "constructor")).toBeUndefined();
    expect(repoSettingsFor(settings, "__proto__")).toBeUndefined();
  });
});

describe("baseReviewArgv", () => {
  it("runs entire review with or without a profile", () => {
    expect(baseReviewArgv(repoSettingsSchema.parse({}))).toEqual(["entire", "review"]);
    expect(baseReviewArgv(repoSettingsSchema.parse({ profile: "quick" }))).toEqual([
      "entire",
      "review",
      "--profile",
      "quick",
    ]);
  });

  it("runs the configured command in command mode", () => {
    const repo = repoSettingsSchema.parse({
      mode: "command",
      profile: "ignored",
      command: ["scripts/review-gate", "run"],
    });
    const argv = baseReviewArgv(repo);
    expect(argv).toEqual(["scripts/review-gate", "run"]);
    argv.push("--extra");
    expect(repo.command).toEqual(["scripts/review-gate", "run"]);
  });
});
