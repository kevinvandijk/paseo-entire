import type { ActivityFs } from "./fs";

const CHUNK_BYTES = 256 * 1024;
/** Bytes before the saved offset that must still be there for reading to continue from it. */
const BOUNDARY_BYTES = 64;
/** Lines longer than this (a huge tool result, say) are skipped rather than buffered. */
export const DEFAULT_MAX_LINE_BYTES = 8 * 1024 * 1024;
/** How much one `read()` takes in, so a large file is caught up over several polls. */
export const DEFAULT_MAX_BYTES_PER_READ = 8 * 1024 * 1024;

export interface JsonlTailOptions {
  maxLineBytes?: number;
  maxBytesPerRead?: number;
  /**
   * Where the first read of a file of `size` bytes starts. Lines before it are never read, and a
   * line cut by it is skipped. Defaults to the start of the file.
   */
  initialOffset?: (size: number) => number;
}

export interface JsonlTailHandler {
  /** One parsed JSON value per complete line. Lines that are not JSON are skipped. */
  record(value: unknown): void;
  /** The file shrank, was rewritten or replaced; the next records start from its beginning. */
  reset(): void;
}

export interface JsonlTailResult {
  /** False when the file does not exist (yet). */
  exists: boolean;
  bytesRead: number;
  /** Whether bytes remain after this read's budget. */
  behind: boolean;
}

/**
 * Follows a JSON-lines file another process appends to. Each `read()` continues from the saved
 * offset, buffers a partial last line until it is finished, and reads at most a fixed number of
 * bytes, so a large file is never loaded whole.
 */
export class JsonlTail {
  private offset = 0;
  private ino: number | undefined;
  /** The last bytes read, ending at `offset`. */
  private boundary: Buffer = Buffer.alloc(0);
  private started = false;
  private pending: Buffer[] = [];
  private pendingBytes = 0;
  /** Skipping up to the next newline: an over-long line, or the line cut by the initial offset. */
  private discarding = false;
  private readonly maxLineBytes: number;
  private readonly maxBytesPerRead: number;
  /** Lines that were not JSON or that the handler failed on. */
  skippedLines = 0;

  constructor(
    readonly filePath: string,
    private readonly fs: ActivityFs,
    private readonly options: JsonlTailOptions = {},
  ) {
    this.maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
    this.maxBytesPerRead = options.maxBytesPerRead ?? DEFAULT_MAX_BYTES_PER_READ;
  }

  async read(handler: JsonlTailHandler): Promise<JsonlTailResult> {
    const info = await this.fs.stat(this.filePath);
    if (!info?.isFile) return { exists: false, bytesRead: 0, behind: false };

    if (!this.started) {
      this.started = true;
      this.ino = info.ino;
      await this.seekInitial(info.size);
    } else if (await this.replaced(info)) {
      this.ino = info.ino;
      this.offset = 0;
      this.boundary = Buffer.alloc(0);
      this.clearPending();
      this.discarding = false;
      handler.reset();
    }

    let bytesRead = 0;
    while (this.offset < info.size && bytesRead < this.maxBytesPerRead) {
      const length = Math.min(CHUNK_BYTES, info.size - this.offset, this.maxBytesPerRead - bytesRead);
      const chunk = await this.fs.read(this.filePath, this.offset, length);
      if (chunk.length === 0) break;
      this.offset += chunk.length;
      bytesRead += chunk.length;
      this.remember(chunk);
      this.consume(chunk, handler);
    }
    return { exists: true, bytesRead, behind: this.offset < info.size };
  }

  private async seekInitial(size: number): Promise<void> {
    const start = Math.max(0, Math.min(size, Math.floor(this.options.initialOffset?.(size) ?? 0)));
    this.offset = start;
    if (start === 0) return;
    const before = Math.min(start, BOUNDARY_BYTES);
    this.boundary = await this.fs.read(this.filePath, start - before, before).catch(() => Buffer.alloc(0));
    // Starting mid-file: skip the cut line unless the offset falls just after a newline.
    this.discarding = this.boundary[this.boundary.length - 1] !== 0x0a;
  }

  /**
   * Whether the file is no longer the one read so far: another file at the path, shorter than the
   * saved offset, or different bytes just before it (rewritten in place, even if longer now).
   */
  private async replaced(info: { size: number; ino: number }): Promise<boolean> {
    // Not birthtime: where a file system lacks it, Node reports ctime, which every append changes.
    if (info.ino !== 0 && this.ino !== undefined && this.ino !== 0 && info.ino !== this.ino) return true;
    if (info.size < this.offset) return true;
    if (this.boundary.length === 0) return false;
    const current = await this.fs
      .read(this.filePath, this.offset - this.boundary.length, this.boundary.length)
      .catch(() => Buffer.alloc(0));
    return !current.equals(this.boundary);
  }

  private remember(chunk: Buffer): void {
    if (chunk.length >= BOUNDARY_BYTES) {
      this.boundary = Buffer.from(chunk.subarray(chunk.length - BOUNDARY_BYTES));
      return;
    }
    const joined = Buffer.concat([this.boundary, chunk]);
    this.boundary = Buffer.from(joined.subarray(Math.max(0, joined.length - BOUNDARY_BYTES)));
  }

  private consume(chunk: Buffer, handler: JsonlTailHandler): void {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      if (newline === -1) {
        this.keepPending(chunk.subarray(start));
        return;
      }
      const piece = chunk.subarray(start, newline);
      start = newline + 1;
      if (this.discarding) {
        this.discarding = false;
        this.clearPending();
        continue;
      }
      if (this.pendingBytes + piece.length > this.maxLineBytes) {
        this.clearPending();
        this.skippedLines += 1;
        continue;
      }
      const line = this.pending.length > 0 ? Buffer.concat([...this.pending, piece]) : piece;
      this.clearPending();
      this.emit(line, handler);
    }
  }

  private keepPending(rest: Buffer): void {
    if (rest.length === 0 || this.discarding) return;
    if (this.pendingBytes + rest.length > this.maxLineBytes) {
      this.clearPending();
      this.discarding = true;
      this.skippedLines += 1;
      return;
    }
    // Copy, so the pending piece does not keep the whole chunk alive.
    this.pending.push(Buffer.from(rest));
    this.pendingBytes += rest.length;
  }

  private clearPending(): void {
    this.pending = [];
    this.pendingBytes = 0;
  }

  private emit(line: Buffer, handler: JsonlTailHandler): void {
    const text = line.toString("utf8").trim();
    if (!text) return;
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.skippedLines += 1;
      return;
    }
    try {
      handler.record(value);
    } catch {
      this.skippedLines += 1;
    }
  }
}
