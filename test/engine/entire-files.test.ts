import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  type FileReader,
  SessionStateCache,
  sameOwnerProcess,
  agentIdFromType,
  findRunManifest,
  isLiveReviewSession,
  parseSourceLabel,
  readManifests,
  readSessionStates,
  stampToMs,
} from "../../server/engine/entire-files";
import { CHECKOUT, COMMON_DIR, MANIFEST_NAME, manifestJson, sessionStateJson } from "../fixtures/entire";

function memoryFiles(files: Record<string, string>, times: Record<string, number> = {}, reads = { count: 0 }): FileReader {
  return {
    async readFile(file) {
      if (!(file in files)) throw new Error(`ENOENT ${file}`);
      reads.count += 1;
      return files[file] as string;
    },
    async stat(file) {
      if (!(file in files)) throw new Error(`ENOENT ${file}`);
      return { mtimeMs: times[file] ?? 0, size: (files[file] as string).length };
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
  const entry = (stamp: string, created: string | undefined, overrides: Record<string, unknown> = {}) => ({
    file: `${manifests}/${stamp}-x.json`,
    stamp,
    stampMs: stampToMs(stamp) as number,
    manifest: { version: 1, worktree_path: CHECKOUT, created_at: created, sources: [], ...overrides },
  });
  const entireStartedAtMs = Date.UTC(2026, 0, 2, 3, 4, 5, 600);
  const endedAtMs = Date.UTC(2026, 0, 2, 3, 5, 0);
  const run = { worktreePath: CHECKOUT, entireStartedAtMs, endedAtMs };

  it("only takes a manifest created while this run's Entire process ran", () => {
    // 50 ms before Entire started: an earlier review's manifest, never this run's result.
    expect(findRunManifest([entry("20260102T030405", "2026-01-02T03:04:05.550Z")], run)).toBeUndefined();
    expect(findRunManifest([entry("20260102T030404", "2026-01-02T03:04:04.000Z")], run)).toBeUndefined();
    // After the run ended.
    expect(findRunManifest([entry("20260102T030501", "2026-01-02T03:05:01.000Z")], run)).toBeUndefined();
    // Missing or invalid creation time.
    expect(findRunManifest([entry("20260102T030410", undefined)], run)).toBeUndefined();
    expect(findRunManifest([entry("20260102T030410", "soon")], run)).toBeUndefined();
    expect(findRunManifest([entry("20260102T030405", "2026-01-02T03:04:05.700Z")], run)?.stamp).toBe("20260102T030405");
  });

  it("takes the earliest eligible manifest for this checkout", () => {
    const all = [
      entry("20260102T030450", "2026-01-02T03:04:50Z"),
      entry("20260102T030410", "2026-01-02T03:04:10Z"),
      entry("20260102T030409", "2026-01-02T03:04:09Z", { worktree_path: "/tmp/example-repo-other" }),
      entry("20260102T030408", "2026-01-02T03:04:08Z", { worktree_path: undefined }),
    ];
    expect(findRunManifest(all, run)?.stamp).toBe("20260102T030410");
  });

  it("uses only the printed findings handle when there is one", () => {
    const all = [entry("20260102T030410", "2026-01-02T03:04:10Z"), entry("20260102T030420", "2026-01-02T03:04:20Z")];
    expect(findRunManifest(all, { ...run, findingsHandle: "20260102T030420" })?.stamp).toBe("20260102T030420");
    expect(findRunManifest(all, { ...run, findingsHandle: "20260102T030430" })).toBeUndefined();
  });

  it("requires one of this run's reviewer sessions when they are known", () => {
    const other = entry("20260102T030410", "2026-01-02T03:04:10Z", { sources: [{ session_id: "session-other" }] });
    const ours = entry("20260102T030420", "2026-01-02T03:04:20Z", { sources: [{ session_id: "session-ours" }] });
    const empty = entry("20260102T030415", "2026-01-02T03:04:15Z", { sources: [] });
    const known = { ...run, sessionIds: new Set(["session-ours"]) };
    expect(findRunManifest([other, empty, ours], known)?.stamp).toBe("20260102T030420");
    expect(findRunManifest([other, empty], known)).toBeUndefined();
    expect(findRunManifest([other], { ...run, sessionIds: new Set() })?.stamp).toBe("20260102T030410");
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

  it("rereads only changed files, within a budget per pass", async () => {
    const files: Record<string, string> = {};
    const times: Record<string, number> = {};
    for (let index = 0; index < 100; index += 1) {
      const id = `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      files[`${sessions}/${id}.json`] = sessionStateJson({ session_id: id, phase: "ended", ended_at: "2026-01-02T04:05:00+01:00" });
    }
    const reads = { count: 0 };
    const cache = new SessionStateCache(memoryFiles(files, times, reads), 60);
    expect(await cache.read(COMMON_DIR)).toHaveLength(60);
    expect(reads.count).toBe(60);
    expect(await cache.read(COMMON_DIR)).toHaveLength(100);
    expect(reads.count).toBe(100);
    await cache.read(COMMON_DIR);
    expect(reads.count).toBe(100);

    const changed = `${sessions}/00000000-0000-4000-8000-000000000007.json`;
    times[changed] = 1;
    await cache.read(COMMON_DIR);
    expect(reads.count).toBe(101);
    delete files[changed];
    expect(await cache.read(COMMON_DIR)).toHaveLength(99);
  });

  it("tells a session's owner from a later process with the same pid", async () => {
    const files = memoryFiles({ [`${sessions}/00000000-0000-4000-8000-0000000000b1.json`]: sessionStateJson() });
    const [state] = await readSessionStates(COMMON_DIR, files);
    expect(state?.ownerStartedAtMs).toBe(1767322446100);
    expect(sameOwnerProcess(state?.ownerStartedAtMs, 1767322446000)).toBe(true);
    expect(sameOwnerProcess(state?.ownerStartedAtMs, 1767322460000)).toBe(false);
    expect(sameOwnerProcess(undefined, 1767322446000)).toBe(false);
  });

  it("maps agent display names to ids", () => {
    expect(agentIdFromType("Claude Code")).toBe("claude-code");
    expect(agentIdFromType("Codex")).toBe("codex");
    expect(agentIdFromType(undefined)).toBeUndefined();
  });
});
