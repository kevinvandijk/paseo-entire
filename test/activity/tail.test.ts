import { renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nodeActivityFs } from "../../server/activity/fs";
import { JsonlTail } from "../../server/activity/tail";
import { appendText, createSandbox, jsonl, type Sandbox } from "./fixtures";

let sandbox: Sandbox;
let file: string;

beforeEach(() => {
  sandbox = createSandbox();
  file = path.join(sandbox.root, "session.jsonl");
});
afterEach(() => sandbox.cleanup());

function collector() {
  const records: unknown[] = [];
  let resets = 0;
  return {
    records,
    get resets() {
      return resets;
    },
    handler: {
      record: (value: unknown) => records.push(value),
      reset: () => {
        resets += 1;
        records.length = 0;
      },
    },
  };
}

describe("JsonlTail", () => {
  it("reports a missing file without throwing", async () => {
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    expect(await tail.read(sink.handler)).toEqual({ exists: false, bytesRead: 0, behind: false });
  });

  it("holds a partial last line until the writer finishes it", async () => {
    writeFileSync(file, `${jsonl([{ n: 1 }])}{"n":`);
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }]);

    appendText(file, "2}");
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }]);

    appendText(file, `\n${jsonl([{ n: 3 }])}`);
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("delivers only new records as the file grows", async () => {
    writeFileSync(file, jsonl([{ n: 1 }, { n: 2 }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    appendText(file, jsonl([{ n: 3 }]));
    await tail.read(sink.handler);
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("skips lines that are not JSON and lines that are too long", async () => {
    const long = JSON.stringify({ blob: "x".repeat(200) });
    writeFileSync(file, `not json\n${long}\n\n${jsonl([{ n: 1 }])}`);
    const tail = new JsonlTail(file, nodeActivityFs, { maxLineBytes: 100 });
    const sink = collector();
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }]);
    expect(tail.skippedLines).toBe(2);
  });

  it("skips an over-long line that arrives in pieces", async () => {
    writeFileSync(file, `{"blob":"${"x".repeat(80)}`);
    const tail = new JsonlTail(file, nodeActivityFs, { maxLineBytes: 100 });
    const sink = collector();
    await tail.read(sink.handler);
    appendText(file, `${"x".repeat(80)}"}\n${jsonl([{ n: 1 }])}`);
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 1 }]);
  });

  it("reads a bounded amount per call and catches up on later calls", async () => {
    const records = Array.from({ length: 50 }, (_, n) => ({ n, pad: "y".repeat(20) }));
    writeFileSync(file, jsonl(records));
    const tail = new JsonlTail(file, nodeActivityFs, { maxBytesPerRead: 200 });
    const sink = collector();
    const first = await tail.read(sink.handler);
    expect(first.bytesRead).toBe(200);
    expect(first.behind).toBe(true);
    expect(sink.records.length).toBeLessThan(50);
    for (let i = 0; i < 20; i += 1) await tail.read(sink.handler);
    expect(sink.records).toEqual(records);
  });

  it("decodes multi-byte characters split across read chunks", async () => {
    const text = "é".repeat(200_000);
    writeFileSync(file, jsonl([{ text }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ text }]);
  });

  it("starts over when the file is truncated", async () => {
    writeFileSync(file, jsonl([{ n: 1 }, { n: 2 }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    writeFileSync(file, jsonl([{ n: 9 }]));
    await tail.read(sink.handler);
    expect(sink.resets).toBe(1);
    expect(sink.records).toEqual([{ n: 9 }]);
  });

  it("starts over when the file is rewritten in place and is longer than before", async () => {
    writeFileSync(file, jsonl([{ n: 1 }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    // Same inode, truncated and rewritten between two reads.
    writeFileSync(file, jsonl([{ n: 222 }, { n: 333 }]));
    await tail.read(sink.handler);
    expect(sink.resets).toBe(1);
    expect(sink.records).toEqual([{ n: 222 }, { n: 333 }]);
  });

  it("starts over when another file takes the path (rotation)", async () => {
    writeFileSync(file, jsonl([{ n: 1 }, { n: 2 }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    renameSync(file, `${file}.1`);
    writeFileSync(file, jsonl([{ n: 1 }, { n: 2 }, { n: 3 }]));
    await tail.read(sink.handler);
    expect(sink.resets).toBe(1);
    expect(sink.records).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
  });

  it("keeps reading when the bytes before its offset are unchanged", async () => {
    writeFileSync(file, jsonl([{ n: 1 }]));
    const tail = new JsonlTail(file, nodeActivityFs);
    const sink = collector();
    await tail.read(sink.handler);
    appendText(file, jsonl([{ n: 2 }]));
    await tail.read(sink.handler);
    await tail.read(sink.handler);
    expect(sink.resets).toBe(0);
    expect(sink.records).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it("skips the line cut by an initial offset", async () => {
    writeFileSync(file, jsonl([{ n: 1 }, { n: 2 }, { n: 3 }]));
    const tail = new JsonlTail(file, nodeActivityFs, { initialOffset: () => 3 });
    const sink = collector();
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 2 }, { n: 3 }]);
  });

  it("keeps a line that starts exactly at the initial offset", async () => {
    const first = jsonl([{ n: 1 }]);
    writeFileSync(file, first + jsonl([{ n: 2 }]));
    const tail = new JsonlTail(file, nodeActivityFs, { initialOffset: () => first.length });
    const sink = collector();
    await tail.read(sink.handler);
    expect(sink.records).toEqual([{ n: 2 }]);
  });
});
