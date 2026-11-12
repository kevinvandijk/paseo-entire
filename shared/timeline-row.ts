import { z } from "zod";

/**
 * The timeline row the daemon appends to the agent that started a review: a small projection of
 * the run, re-appended under the same id as the run changes. Paseo caps row data at 64 KiB; rows
 * stay under `TIMELINE_ROW_BUDGET_BYTES`, and never carry reviewer outputs or gate JSON.
 *
 * The schema is lenient on purpose: every field except the identity is optional, a field of an
 * unexpected type is dropped rather than failing the row, and unknown fields pass through, so a
 * newer daemon never turns a row into "Plugin timeline item unavailable".
 */

export const TIMELINE_ROW_KIND = "entire-review-run";
export const TIMELINE_ROW_VERSION = 1;
export const TIMELINE_ROW_BUDGET_BYTES = 8 * 1024;

export const TIMELINE_LIMITS = {
  reviewers: 8,
  activity: 120,
  verdict: 60,
  summary: 600,
  problems: 3,
  problem: 160,
  failure: 300,
  label: 120,
} as const;

const optionalString = z.string().optional().catch(undefined);
const optionalNumber = z.number().optional().catch(undefined);

export const timelineRowReviewerSchema = z
  .object({
    label: z.string().catch("Reviewer"),
    state: z.string().catch("unknown"),
    activity: optionalString,
    verdict: optionalString,
    tone: optionalString,
    findings: optionalNumber,
    startedAt: optionalString,
    endedAt: optionalString,
  })
  .passthrough();

export const timelineRowSchema = z
  .object({
    runId: z.string(),
    workspaceId: z.string(),
    phase: z.string(),
    startedAt: z.string(),
    endedAt: optionalString,
    updatedAt: optionalString,
    reviewers: z.array(timelineRowReviewerSchema).optional().catch(undefined),
    judge: z
      .object({ label: z.string().catch(""), state: z.string().catch("waiting") })
      .passthrough()
      .optional()
      .catch(undefined),
    verdict: z
      .object({ value: z.string(), tone: z.string().catch("neutral"), summary: optionalString })
      .passthrough()
      .optional()
      .catch(undefined),
    findingsCount: optionalNumber,
    problemsCount: optionalNumber,
    problems: z.array(z.string()).optional().catch(undefined),
    exitCode: z.number().nullable().optional().catch(undefined),
    failure: optionalString,
  })
  .passthrough();

export type TimelineRow = z.output<typeof timelineRowSchema>;
export type TimelineRowReviewer = z.output<typeof timelineRowReviewerSchema>;

/** The id of a run's row; appending it again replaces the row. */
export function timelineRowId(runId: string): string {
  return `run-${runId}`;
}
