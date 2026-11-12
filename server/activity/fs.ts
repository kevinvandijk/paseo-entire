import { open, readdir, realpath, stat } from "node:fs/promises";

/** The file system calls the activity tracker makes. Every call resolves; misses are `undefined`. */
export interface ActivityFileInfo {
  size: number;
  mtimeMs: number;
  /** Changes when the file is replaced; 0 when the file system does not report it. */
  ino: number;
  isFile: boolean;
  isDirectory: boolean;
}

export interface ActivityFs {
  stat(filePath: string): Promise<ActivityFileInfo | undefined>;
  readdir(dirPath: string): Promise<string[] | undefined>;
  /** Up to `length` bytes from `position`; shorter at the end of the file. May reject. */
  read(filePath: string, position: number, length: number): Promise<Buffer>;
  realpath(filePath: string): Promise<string | undefined>;
}

export const nodeActivityFs: ActivityFs = {
  async stat(filePath) {
    try {
      const info = await stat(filePath);
      return {
        size: info.size,
        mtimeMs: info.mtimeMs,
        ino: info.ino,
        isFile: info.isFile(),
        isDirectory: info.isDirectory(),
      };
    } catch {
      return undefined;
    }
  },
  async readdir(dirPath) {
    try {
      return await readdir(dirPath);
    } catch {
      return undefined;
    }
  },
  async read(filePath, position, length) {
    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, position);
      return buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
  },
  async realpath(filePath) {
    try {
      return await realpath(filePath);
    } catch {
      return undefined;
    }
  },
};

/** A whole small file as text, or undefined when it is missing, unreadable or larger than `maxBytes`. */
export async function readSmallFile(
  fs: ActivityFs,
  filePath: string,
  maxBytes: number,
): Promise<string | undefined> {
  const info = await fs.stat(filePath);
  if (!info?.isFile || info.size > maxBytes) return undefined;
  try {
    return (await fs.read(filePath, 0, info.size)).toString("utf8");
  } catch {
    return undefined;
  }
}

/**
 * The complete lines at the start of a file, parsed as JSON (unparseable lines are skipped), read
 * up to `maxBytes`. `complete` is false when the file ended inside a line it may still finish.
 */
export async function readJsonlHead(
  fs: ActivityFs,
  filePath: string,
  maxBytes: number,
): Promise<{ records: unknown[]; complete: boolean; truncated: boolean } | undefined> {
  const info = await fs.stat(filePath);
  if (!info?.isFile) return undefined;
  let buffer: Buffer;
  try {
    buffer = await fs.read(filePath, 0, Math.min(info.size, maxBytes));
  } catch {
    return undefined;
  }
  const end = buffer.lastIndexOf(0x0a);
  const body = end === -1 ? "" : buffer.subarray(0, end).toString("utf8");
  const records: unknown[] = [];
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A line in a format we do not know; the caller decides from the rest.
    }
  }
  return {
    records,
    complete: end === buffer.length - 1,
    truncated: info.size > maxBytes,
  };
}
