import path from "node:path";
import { normalizeAgentName } from "./entire";
import type { ActivityFs } from "./fs";
import { asRecord, asString, parseTime } from "./json";
import { JsonlTail } from "./tail";

/**
 * Entire's JSON-lines log in the checkout, `.entire/logs/entire.log`:
 * `{ time, level, msg, component, agent, event, session_id, ... }`. Lifecycle lines (session-start,
 * turn-start, turn-end, session-end and phase transitions) give live per-session events for
 * reviewers whose hooks ran. Other lines are ignored; some carry another session's id.
 */

export interface EntireLogSession {
  agent?: string;
  model?: string;
  /** `session_ref` on lifecycle lines: the session's transcript. */
  transcriptPath?: string;
  startedAtMs?: number;
  turnActive: boolean;
  endedAtMs?: number;
  lastEventAtMs?: number;
}

type Lifecycle = "start" | "turn-start" | "turn-end" | "end";

const BY_MESSAGE: Record<string, Lifecycle> = {
  "session-start": "start",
  "turn-start": "turn-start",
  "turn-end": "turn-end",
  "session-end": "end",
};

const BY_EVENT: Record<string, Lifecycle> = {
  SessionStart: "start",
  TurnStart: "turn-start",
  TurnEnd: "turn-end",
  SessionEnd: "end",
  SessionStop: "end",
};

const BY_PHASE: Record<string, Lifecycle> = {
  active: "turn-start",
  idle: "turn-end",
  ended: "end",
};

function lifecycleOf(line: Record<string, unknown>): Lifecycle | undefined {
  const message = asString(line.msg);
  if (message === "phase transition") return BY_PHASE[asString(line.to) ?? ""];
  if (message && Object.hasOwn(BY_MESSAGE, message)) return BY_MESSAGE[message];
  // Lifecycle lines carry `component: lifecycle`; fall back to the event name if wording changes.
  if (line.component !== "lifecycle" && line.component !== "session") return undefined;
  const event = asString(line.event);
  return event && Object.hasOwn(BY_EVENT, event) ? BY_EVENT[event] : undefined;
}

/** Only the end of a large log is read: earlier lines predate any run worth following. */
const INITIAL_WINDOW_BYTES = 4 * 1024 * 1024;
const SLACK_MS = 60_000;

export class EntireLogWatcher {
  readonly sessions = new Map<string, EntireLogSession>();
  private readonly tail: JsonlTail;

  constructor(
    fs: ActivityFs,
    checkout: string,
    private readonly sinceMs: number,
    private readonly now: () => number,
  ) {
    this.tail = new JsonlTail(path.join(checkout, ".entire", "logs", "entire.log"), fs, {
      initialOffset: (size) => Math.max(0, size - INITIAL_WINDOW_BYTES),
    });
  }

  async read(): Promise<void> {
    await this.tail.read({
      record: (value) => this.consume(value),
      reset: () => this.sessions.clear(),
    });
  }

  private consume(value: unknown): void {
    const line = asRecord(value);
    const sessionId = asString(line?.session_id);
    if (!line || !sessionId) return;
    const kind = lifecycleOf(line);
    if (!kind) return;
    const time = parseTime(line.time);
    if (time !== undefined && time < this.sinceMs - SLACK_MS) return;

    let session = this.sessions.get(sessionId);
    if (!session) {
      session = { turnActive: false };
      this.sessions.set(sessionId, session);
    }
    session.agent ??= normalizeAgentName(asString(line.agent));
    session.model = asString(line.model) ?? session.model;
    const ref = asString(line.session_ref);
    if (ref && path.isAbsolute(ref) && ref.endsWith(".jsonl")) session.transcriptPath = ref;
    if (time !== undefined) session.lastEventAtMs = time;

    switch (kind) {
      case "start":
        session.startedAtMs ??= time;
        session.endedAtMs = undefined;
        break;
      case "turn-start":
        session.turnActive = true;
        session.endedAtMs = undefined;
        break;
      case "turn-end":
        session.turnActive = false;
        break;
      case "end":
        session.turnActive = false;
        session.endedAtMs ??= time ?? this.now();
        break;
    }
  }
}
