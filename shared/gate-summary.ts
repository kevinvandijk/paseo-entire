import { capitalize, type Tone } from "./review-format";

/**
 * A gate status command prints JSON this plugin does not know. These rules pick out a summary
 * from common top-level keys and describe the rest as a readable tree.
 */

export interface GateSummary {
  badge?: { label: string; tone: Tone };
  bullets: string[];
  /** Reasons beyond the first five. */
  more: number;
  /** Whether any key was recognized; without one the details start expanded. */
  recognized: boolean;
}

const STATUS_KEYS = ["outcome", "status", "result", "state"] as const;
const BOOLEAN_KEYS = ["ok", "pass", "passed"] as const;
const REASON_KEYS = ["reasons", "errors", "problems", "warnings", "messages"] as const;
const MAX_BULLETS = 5;

const TONES: [readonly string[], Tone][] = [
  [["pass", "passed", "ok", "success", "succeeded", "complete", "approved"], "success"],
  [["fail", "failed", "error", "blocked", "rejected"], "danger"],
  [["warn", "warning", "pending", "incomplete", "running"], "warning"],
];

export function gateTone(value: string): Tone {
  const normalized = value.trim().toLowerCase();
  return TONES.find(([words]) => words.includes(normalized))?.[1] ?? "neutral";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function summarizeGate(json: unknown): GateSummary {
  if (!isRecord(json)) return { bullets: [], more: 0, recognized: false };
  let badge: GateSummary["badge"];
  for (const key of STATUS_KEYS) {
    const value = json[key];
    if (typeof value === "string" && value.trim()) {
      badge = { label: capitalize(value.trim()), tone: gateTone(value) };
      break;
    }
  }
  if (!badge) {
    for (const key of BOOLEAN_KEYS) {
      const value = json[key];
      if (typeof value === "boolean") {
        badge = value ? { label: "Pass", tone: "success" } : { label: "Fail", tone: "danger" };
        break;
      }
    }
  }
  let reasons: string[] = [];
  for (const key of REASON_KEYS) {
    const value = json[key];
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
      reasons = value as string[];
      break;
    }
  }
  return {
    ...(badge ? { badge } : {}),
    bullets: reasons.slice(0, MAX_BULLETS),
    more: Math.max(0, reasons.length - MAX_BULLETS),
    recognized: badge !== undefined || reasons.length > 0,
  };
}

/** `roundsComplete` → "Rounds complete", `last_round` → "Last round". */
export function humanizeKey(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return capitalize(words);
}

/** The label for an array item: its `id`, `name` or `slot`, else its position (1-based). */
export function itemLabel(item: unknown, index: number): string {
  if (isRecord(item)) {
    for (const key of ["id", "name", "slot"]) {
      const value = item[key];
      if (typeof value === "string" || typeof value === "number") return String(value);
    }
  }
  return String(index + 1);
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/;
const LONG_HEX = /^[0-9a-f]{20,}$/i;

export type GateValue =
  | { kind: "text"; text: string; long: boolean }
  | { kind: "hex"; short: string; full: string }
  | { kind: "time"; iso: string }
  | { kind: "boolean"; value: boolean }
  | { kind: "none" }
  | { kind: "number"; text: string }
  | { kind: "object"; count: number }
  | { kind: "array"; count: number };

/** How one JSON value shows in the tree. */
export function describeGateValue(value: unknown): GateValue {
  if (value === null || value === undefined) return { kind: "none" };
  if (typeof value === "boolean") return { kind: "boolean", value };
  if (typeof value === "number") return { kind: "number", text: String(value) };
  if (typeof value === "string") {
    if (LONG_HEX.test(value)) return { kind: "hex", short: `${value.slice(0, 12)}…`, full: value };
    if (ISO_TIME.test(value) && Number.isFinite(Date.parse(value))) return { kind: "time", iso: value };
    return { kind: "text", text: value, long: value.length > 160 };
  }
  if (Array.isArray(value)) return { kind: "array", count: value.length };
  if (isRecord(value)) return { kind: "object", count: Object.keys(value).length };
  return { kind: "text", text: String(value), long: false };
}

/** The summary bullets for a findings message: `Gate status: fail` plus reasons. */
export function gateMessageLines(json: unknown, heading = "Gate status"): string[] {
  const summary = summarizeGate(json);
  if (!summary.recognized) return [];
  const lines = [`${heading}: ${summary.badge ? summary.badge.label.toLowerCase() : "unknown"}`];
  for (const bullet of summary.bullets) lines.push(`- ${bullet}`);
  if (summary.more > 0) lines.push(`- and ${summary.more} more`);
  return lines;
}
