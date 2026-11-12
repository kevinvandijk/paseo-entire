import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type FileReader,
  agentIdFromType,
  findRunManifest,
  isLiveReviewSession,
  parseSourceLabel,
  readManifests,
  readSessionStates,
  stampToMs,
} from "../../server/engine/entire-files";
import { CHECKOUT, COMMON_DIR, MANIFEST_NAME, manifestJson, sessionStateJson } from "../fixtures/entire";

function memoryFiles(files: Record<string, string>): FileReader {
  return {
    async readFile(file) {
      if (!(file in files)) throw new Error(`ENOENT ${file}`);
      return files[file] as string;
    },
    async readdir(directory) {
      const names = Object.keys(files)
        .filter((file) => path.dirname(file) === directory)
        .map((file) => path.basename(file));
      if (names.length === 0) throw new Error(`ENOENT ${directory}`);
      return names;
    },
  };
}

const manifests = `${COMMON_DIR}/entire-review/manifests`;
const sessions = `${COMMON_DIR}/entire-sessions`;

describe("stampToMs", () => {
  it("reads UTC run stamps", () => {
    expect(stampToMs("20260102T030405")).toBe(Date.UTC(2026, 0, 2, 3, 4, 5));
    expect(stampToMs("2026-01-02")).toBeNull();
  });
});

describe("readManifests", () => {
  it("reads version 1 manifests newest first and skips the rest", async () => {
    const files = memoryFiles({
      [`${manifests}/${MANIFEST_NAME}`]: manifestJson(),
      [`${manifests}/20260102T020000-00000000-0000-4000-8000-0000000000a0.json`]: manifestJson({
        sources: "not a list",
      }),
      [`${manifests}/20260102T030500-00000000-0000-4000-8000-0000000000a2.json`]: manifestJson({ version: 2 }),
      [`${manifests}/20260102T030600-00000000-0000-4000-8000-0000000000a3.json`]: "{ partly written",
      [`${manifests}/notes.txt`]: "ignored",
    });
    const found = await readManifests(COMMON_DIR, { files });
    expect(found.map((entry) => entry.stamp)).toEqual(["20260102T030405", "20260102T020000"]);
    expect(found[1]?.manifest.sources).toEqual([]);
    expect(found[0]?.manifest.sources[0]?.status).toBe("succeeded");
    expect(await readManifests(COMMON_DIR, { files, sinceMs: Date.UTC(2026, 0, 2, 3, 0, 0) })).toHaveLength(1);
    expect(await readManifests("/tmp/no-such-repo/.git", { files })).toEqual([]);
  });
});

describe("findRunManifest", () => {
  const entry = (stamp: string, worktree = CHECKOUT) => ({
    file: `${manifests}/${stamp}-x.json`,
    stamp,
    stampMs: stampToMs(stamp) as number,
    manifest: { version: 1, worktree_path: worktree, sources: [] },
  });
  const all = [
    entry("20260102T030900"),
    entry("20260102T030405"),
    entry("20260102T030300"),
    entry("20260102T030410", "/tmp/example-repo-other"),
  ];

  it("prefers the manifest named by the findings handle", () => {
    expect(
      findRunManifest(all, {
        worktreePath: CHECKOUT,
        startedAtMs: Date.UTC(2026, 0, 2, 3, 0, 0),
        findingsHandle: "20260102T030405",
      })?.stamp,
    ).toBe("20260102T030405");
  });

  it("otherwise takes the first manifest for this checkout after the start", () => {
    const startedAtMs = Date.UTC(2026, 0, 2, 3, 4, 5, 600);
    expect(findRunManifest(all, { worktreePath: CHECKOUT, startedAtMs })?.stamp).toBe("20260102T030405");
    expect(
      findRunManifest(all, { worktreePath: CHECKOUT, startedAtMs: Date.UTC(2026, 0, 2, 4, 0, 0) }),
    ).toBeUndefined();
  });
});

describe("parseSourceLabel", () => {
  it("splits slot, agent and model", () => {
    expect(parseSourceLabel("codex:model-b-1  (codex, model model-b.1)")).toEqual({
      slot: "codex:model-b-1",
      agent: "codex",
      model: "model-b.1",
    });
    expect(parseSourceLabel("custom (local)")).toEqual({ slot: "custom", agent: "local", model: undefined });
    expect(parseSourceLabel("just-a-label")).toEqual({ slot: "just-a-label" });
  });
});

describe("session state", () => {
  it("reads reviewer sessions and recognises live ones for a checkout", async () => {
    const files = memoryFiles({
      [`${sessions}/00000000-0000-4000-8000-0000000000b1.json`]: sessionStateJson(),
      [`${sessions}/00000000-0000-4000-8000-0000000000b2.json`]: sessionStateJson({
        session_id: "00000000-0000-4000-8000-0000000000b2",
        phase: "ended",
        ended_at: "2026-01-02T04:05:00+01:00",
      }),
      [`${sessions}/00000000-0000-4000-8000-0000000000b3.json`]: sessionStateJson({
        session_id: "00000000-0000-4000-8000-0000000000b3",
        kind: undefined,
        phase: "idle",
      }),
      [`${sessions}/00000000-0000-4000-8000-0000000000b1.trail-scope.json`]: "{}",
      [`${sessions}/00000000-0000-4000-8000-0000000000b1.model`]: "model-b.1",
      [`${sessions}/broken.json`]: "{",
    });
    const states = await readSessionStates(COMMON_DIR, files);
    expect(states.map((state) => state.sessionId).sort()).toEqual([
      "00000000-0000-4000-8000-0000000000b1",
      "00000000-0000-4000-8000-0000000000b2",
      "00000000-0000-4000-8000-0000000000b3",
    ]);
    const live = states.filter((state) => isLiveReviewSession(state, CHECKOUT));
    expect(live).toEqual([
      expect.objectContaining({ sessionId: "00000000-0000-4000-8000-0000000000b1", ownerPid: 4103 }),
    ]);
    expect(states.filter((state) => isLiveReviewSession(state, "/tmp/example-repo-other"))).toEqual([]);
  });

  it("maps agent display names to ids", () => {
    expect(agentIdFromType("Claude Code")).toBe("claude-code");
    expect(agentIdFromType("Codex")).toBe("codex");
    expect(agentIdFromType(undefined)).toBeUndefined();
  });
});
