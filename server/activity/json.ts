/** Defensive readers for JSON records whose format belongs to another program. */

export type JsonRecord = Record<string, unknown>;

export function asRecord(value: unknown): JsonRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : undefined;
}

export function asArray(value: unknown): unknown[] | undefined {
  return Array.isArray(value) ? value : undefined;
}

/** A non-empty string, or undefined. */
export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function asPositiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** Milliseconds since the epoch for an ISO-like timestamp string. */
export function parseTime(value: unknown): number | undefined {
  const text = asString(value);
  if (!text) return undefined;
  const time = Date.parse(text);
  return Number.isFinite(time) ? time : undefined;
}

/** Milliseconds since the epoch for a seconds value such as `"1794508144.512025"`. */
export function parseEpochSeconds(value: unknown): number | undefined {
  const seconds = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? Math.round(seconds * 1000) : undefined;
}

export function toEpochMs(value: string | number | Date): number {
  if (typeof value === "number") return value;
  if (value instanceof Date) return value.getTime();
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new TypeError(`Not a timestamp: ${value}`);
  return time;
}

export function parseJsonObject(text: unknown): JsonRecord | undefined {
  if (typeof text !== "string") return asRecord(text);
  try {
    return asRecord(JSON.parse(text));
  } catch {
    return undefined;
  }
}
