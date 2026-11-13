import { describe, expect, it } from "vitest";
import type { RepoInspection } from "../../shared/rpc";
import { checkSettingsWrite } from "../../shared/settings";
import { type RepoDraft, validateRepoDraft } from "../../client/repo-draft";
import { type FormBase, describeSettingsIssue, saveSettingsDocument, submitRepoForm } from "../../client/settings-form";
import { createSettingsStore } from "./settings-store";

const KEY = "/tmp/example-repo";
const EMPTY: RepoDraft = { mode: "profile", profile: "", command: "", statusCommand: "", markerFile: "", extraPath: "" };
const inspection: RepoInspection = {
  repo: { key: KEY, toplevel: KEY, gitDir: `${KEY}/.git`, commonDir: `${KEY}/.git`, isWorktree: false },
  label: "example/repo",
  profiles: ["review-gate"],
  entireSettingsFound: true,
};

function stored(raw: string | null): unknown {
  if (raw === null) throw new Error("nothing was saved");
  return JSON.parse(raw);
}

/** Adds a repository through the form, as Save does, into the store's current document. */
async function addThroughForm(store: ReturnType<typeof createSettingsStore>, draft: Partial<RepoDraft>) {
  const read = await store.read();
  const base: FormBase = { values: read.values, revision: read.revision };
  return submitRepoForm({
    target: { kind: "add", path: "" },
    draft: { ...EMPTY, ...draft },
    path: KEY,
    base,
    inspect: async () => ({ inspection }),
    save: store.save,
  });
}

describe("saving settings through Paseo's settings store", () => {
  it("rejects a key set to undefined with a bare \"Invalid input\", which the form used to send", async () => {
    const store = createSettingsStore();
    const before = { mode: "profile", profile: "review-gate", command: undefined, statusCommand: undefined, markerFile: undefined, extraPath: [] };
    expect(await store.write({ repos: { [KEY]: before } }, "missing")).toEqual({ status: "invalid", error: "Invalid input" });
    expect(store.raw).toBeNull();
  });

  it("saves a first repository in profile mode with the optional fields left empty", async () => {
    const store = createSettingsStore();
    expect((await store.read()).revision).toBe("missing");
    const outcome = await addThroughForm(store, { profile: "review-gate" });
    expect(outcome).toMatchObject({ kind: "saved", key: KEY });
    expect(store.writes.map((write) => write.status)).toEqual(["saved"]);
    expect(stored(store.raw)).toStrictEqual({
      version: 1,
      values: { repos: { [KEY]: { mode: "profile", profile: "review-gate", extraPath: [], label: "example/repo" } } },
    });
  });

  it("saves a first repository in command mode, without the hidden profile", async () => {
    const store = createSettingsStore();
    const outcome = await addThroughForm(store, { mode: "command", profile: "review-gate", command: "scripts/review-gate run" });
    expect(outcome).toMatchObject({ kind: "saved", key: KEY });
    expect(stored(store.raw)).toStrictEqual({
      version: 1,
      values: { repos: { [KEY]: { mode: "command", command: ["scripts/review-gate", "run"], extraPath: [], label: "example/repo" } } },
    });
  });

  it("saves the optional fields when they are filled in, and drops them again when cleared", async () => {
    const store = createSettingsStore();
    await addThroughForm(store, {
      profile: "review-gate",
      statusCommand: "scripts/review-gate status",
      markerFile: "review-gate/lock",
      extraPath: "/opt/tools/bin",
    });
    expect(stored(store.raw)).toMatchObject({
      values: { repos: { [KEY]: { statusCommand: ["scripts/review-gate", "status"], markerFile: "review-gate/lock", extraPath: ["/opt/tools/bin"] } } },
    });

    const read = await store.read();
    const outcome = await submitRepoForm({
      target: { kind: "edit", key: KEY },
      draft: { ...EMPTY, profile: "review-gate" },
      path: KEY,
      base: { values: read.values, revision: read.revision },
      inspect: async () => ({ error: "unused" }),
      save: store.save,
    });
    expect(outcome).toMatchObject({ kind: "saved" });
    expect(stored(store.raw)).toStrictEqual({
      version: 1,
      values: { repos: { [KEY]: { mode: "profile", profile: "review-gate", extraPath: [], label: "example/repo" } } },
    });
  });

  it("leaves empty fields out of a validated draft instead of setting them to undefined", () => {
    expect(validateRepoDraft({ ...EMPTY, profile: "review-gate" })).toStrictEqual({
      ok: true,
      repo: { mode: "profile", profile: "review-gate", extraPath: [] },
    });
    expect(validateRepoDraft({ ...EMPTY, mode: "command", command: "scripts/review-gate run" })).toStrictEqual({
      ok: true,
      repo: { mode: "command", command: ["scripts/review-gate", "run"], extraPath: [] },
    });
  });
});

describe("naming the field a save is rejected for", () => {
  it("does not send a document Paseo would reject, and names the repository and field", async () => {
    const store = createSettingsStore();
    const read = await store.read();
    const base: FormBase = {
      values: { repos: { ...read.values.repos, "/tmp/other": { mode: "profile", statusCommand: undefined, extraPath: [] } } },
      revision: read.revision,
    };
    const outcome = await submitRepoForm({
      target: { kind: "add", path: "" },
      draft: { ...EMPTY, profile: "review-gate" },
      path: KEY,
      base,
      inspect: async () => ({ inspection }),
      save: store.save,
    });
    expect(outcome).toEqual({
      kind: "invalid",
      errors: {},
      message: "Not saved. /tmp/other › Status command: It has no value (undefined), which settings cannot store.",
      inspection,
    });
    expect(store.writes).toEqual([]);
  });

  it("puts a rejected field of the edited repository under that field", async () => {
    const saved = await saveSettingsDocument(
      { repos: { [KEY]: { mode: "profile", profile: "review-gate", markerFile: undefined, extraPath: [] } } },
      "missing",
      async () => true,
      KEY,
    );
    expect(saved).toEqual({
      kind: "invalid",
      issue: { path: ["repos", KEY, "markerFile"], message: "It has no value (undefined), which settings cannot store." },
      message: "Not saved. Round running marker: It has no value (undefined), which settings cannot store.",
    });
  });

  it("describes schema issues with the form's field names", () => {
    const command = checkSettingsWrite({ repos: { [KEY]: { mode: "command", extraPath: [] } } });
    if (command.ok) throw new Error("expected an issue");
    expect(describeSettingsIssue(command.issue, KEY)).toBe("Command: Enter the command to run, or switch to an Entire profile.");

    const path = checkSettingsWrite({ repos: { [KEY]: { mode: "profile", extraPath: ["/opt/bin", "bin"] } } });
    if (path.ok) throw new Error("expected an issue");
    expect(describeSettingsIssue(path.issue, KEY)).toBe('Extra PATH entries (entry 2): Use an absolute path ("~" is not expanded).');
    expect(describeSettingsIssue(path.issue)).toBe(`${KEY} › Extra PATH entries (entry 2): Use an absolute path ("~" is not expanded).`);

    const key = checkSettingsWrite({ repos: { "relative/repo": { mode: "profile", extraPath: [] } } });
    if (key.ok) throw new Error("expected an issue");
    expect(describeSettingsIssue(key.issue)).toBe("Repository relative/repo: A repository key is the absolute path of its main checkout.");

    expect(checkSettingsWrite({ repos: { [KEY]: { mode: "profile", profile: "review-gate", extraPath: [] } } })).toStrictEqual({
      ok: true,
      values: { repos: { [KEY]: { mode: "profile", profile: "review-gate", extraPath: [] } } },
    });
  });
});
