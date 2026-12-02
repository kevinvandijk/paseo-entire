import { copy } from "./copy";

/** A composed preview, and the run and note it was composed for. */
export interface ComposedPreview {
  runId: string;
  text: string;
  note: string;
}

/** The note as the daemon composes with it: a blank note is no note. */
export function composedNote(note: string): string {
  return note.trim() ? note : "";
}

/**
 * Whether the preview on screen is the message a send would deliver now: composed for this run
 * and the current note. Until then Send waits, since the preview promises exactly what is sent.
 */
export function previewIsCurrent(preview: ComposedPreview | null, runId: string, note: string, failed: boolean): boolean {
  return !failed && preview !== null && preview.runId === runId && preview.note === composedNote(note);
}

/**
 * What the preview area shows: the current preview; the previous one dimmed while the new note's
 * is composed; or "Composing the message…" when there is none for this run (a dialog reused for
 * the next run must not show the last run's message).
 */
export function previewDisplay(
  preview: ComposedPreview | null,
  runId: string,
  note: string,
): { kind: "current" | "stale"; text: string } | { kind: "composing"; text: string } {
  if (preview === null || preview.runId !== runId) return { kind: "composing", text: copy.send.loadingPreview };
  return { kind: preview.note === composedNote(note) ? "current" : "stale", text: preview.text };
}

/**
 * A failed preview: Try again, except for a run the daemon no longer has, whose findings cannot
 * be sent at all.
 */
export function previewProblem(failure: { message: string; code?: string }): { text: string; retryable: boolean } {
  if (failure.code === "run_not_found") return { text: copy.send.runGone, retryable: false };
  return { text: copy.send.previewFailed(failure.message), retryable: true };
}
