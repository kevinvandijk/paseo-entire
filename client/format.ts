/** Times and paths as the panel shows them. Pure functions; `now` is passed in for tests. */

/** Whether two times fall on the same local calendar day. */
function sameDay(a: Date, b: Date): boolean {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

function timeOfDay(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }).format(date);
}

/** `Today 7:29 PM`, `Yesterday 4:02 PM`, `Nov 10, 4:02 PM`. */
export function formatClock(iso: string, nowMs: number, locale?: string): string {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const now = new Date(nowMs);
  if (sameDay(date, now)) return `Today ${timeOfDay(date, locale)}`;
  // The calendar's previous day: a day is 23 or 25 hours long when daylight saving time changes.
  const yesterday = new Date(nowMs);
  yesterday.setDate(yesterday.getDate() - 1);
  if (sameDay(date, yesterday)) return `Yesterday ${timeOfDay(date, locale)}`;
  const options: Intl.DateTimeFormatOptions = { month: "short", day: "numeric" };
  if (new Date(nowMs).getFullYear() !== date.getFullYear()) options.year = "numeric";
  return `${new Intl.DateTimeFormat(locale, options).format(date)}, ${timeOfDay(date, locale)}`;
}

/** A time of day alone: `7:31 PM`. */
export function formatTimeOfDay(iso: string, locale?: string): string {
  const date = new Date(iso);
  return Number.isFinite(date.getTime()) ? timeOfDay(date, locale) : "";
}

/** `just now` (under 10 s), `40s ago`, `2m ago`, `3h ago`, then the date. */
export function formatRelative(iso: string, nowMs: number, locale?: string): string {
  const time = Date.parse(iso);
  if (!Number.isFinite(time)) return "";
  const seconds = Math.max(0, Math.floor((nowMs - time) / 1000));
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return formatClock(iso, nowMs, locale);
}

/** Milliseconds between two ISO times (or until now), never negative. */
export function elapsedMs(startIso: string | undefined, endIso: string | undefined, nowMs: number): number {
  const start = startIso ? Date.parse(startIso) : Number.NaN;
  if (!Number.isFinite(start)) return 0;
  const end = endIso ? Date.parse(endIso) : nowMs;
  return Math.max(0, (Number.isFinite(end) ? end : nowMs) - start);
}

/**
 * When something inside a run stopped, for its duration: its own end, else the run's, and never
 * after the run's end. A reviewer of a finished run never keeps counting.
 */
export function endWithin(ownEnd: string | undefined, runEnd: string | undefined): string | undefined {
  if (!ownEnd) return runEnd;
  if (!runEnd) return ownEnd;
  const own = Date.parse(ownEnd);
  const limit = Date.parse(runEnd);
  return Number.isFinite(own) && Number.isFinite(limit) && own > limit ? runEnd : ownEnd;
}

/**
 * When something inside a run started, for its duration: its own start, but never before the
 * run's (process start times are whole seconds, so a reviewer could seem to start first).
 */
export function startWithin(ownStart: string | undefined, runStart: string | undefined): string | undefined {
  if (!ownStart) return undefined;
  if (!runStart) return ownStart;
  const own = Date.parse(ownStart);
  const limit = Date.parse(runStart);
  return Number.isFinite(own) && Number.isFinite(limit) && own < limit ? runStart : ownStart;
}

/** A path relative to the checkout when inside it, with `~` for the home folder otherwise. */
export function displayPath(path: string, options: { checkout?: string; home?: string } = {}): string {
  const { checkout, home } = options;
  if (checkout && path.startsWith(`${checkout}/`)) return path.slice(checkout.length + 1);
  if (home && (path === home || path.startsWith(`${home}/`))) return `~${path.slice(home.length)}`;
  return path;
}

/** The home folder from a macOS or Linux path, when it is under one. */
export function homeOf(path: string): string | undefined {
  const match = /^(\/Users\/[^/]+|\/home\/[^/]+)(?:\/|$)/.exec(path);
  return match?.[1];
}
