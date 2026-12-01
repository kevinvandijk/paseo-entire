/** A composed preview, and the note it was composed with. */
export interface ComposedPreview {
  text: string;
  note: string;
}

/** The note as the daemon composes with it: a blank note is no note. */
export function composedNote(note: string): string {
  return note.trim() ? note : "";
}

/**
 * Whether the preview on screen is the message a send would deliver now: composed for the
 * current note. Until then Send waits, since the preview promises exactly what is sent.
 */
export function previewIsCurrent(preview: ComposedPreview | null, note: string, failed: boolean): boolean {
  return !failed && preview !== null && preview.note === composedNote(note);
}
