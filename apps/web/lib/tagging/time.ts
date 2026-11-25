// apps/web/lib/tagging/time.ts
/**
 * MEZZALA Tagging Time & Sync Derivation
 * Implements pure sync derivation per MEZZALA Developer Pack §4.3 (time.ts:14-20).
 *
 * Rules:
 * 1. Use the latest anchor at or before video_ms.
 * 2. Between a period_end and the next kickoff, return null.
 * 3. At equal video_ms, the next kickoff beats the previous period's period_end (tie-break).
 * 4. Resume anchors after a cut resume period elapsed time from anchor.period_ms.
 * 5. Before any anchor, return null (not in play).
 * 6. Second half starts at kickoff anchor's period_ms (e.g. 0).
 */

export type AnchorKind = "kickoff" | "period_end" | "resume";

export interface SyncAnchor {
  id?: number;
  sync_set_id?: number;
  period?: number;
  kind: AnchorKind;
  video_ms: number;
  period_ms: number;
}

/**
 * Priority for tie-breaking when multiple anchors have the identical video_ms.
 * Rule: Next kickoff beats previous period_end.
 * Higher number wins.
 */
const KIND_TIEBREAK_PRIORITY: Record<AnchorKind, number> = {
  period_end: 1,
  resume: 2,
  kickoff: 3,
};

/**
 * Pure function to derive period elapsed ms from video_ms and sync anchors.
 * Pack §4.3 (time.ts:14-20)
 *
 * @param videoMs The current video playback offset in milliseconds
 * @param anchors Array of sync anchors for the match
 * @returns Derived period_ms in play, or null if out-of-play / between periods
 */
export function derive(videoMs: number, anchors: SyncAnchor[]): number | null {
  if (!anchors || anchors.length === 0) {
    return null;
  }

  // Find all anchors at or before videoMs
  const eligible = anchors.filter((a) => Number(a.video_ms) <= videoMs);
  if (eligible.length === 0) {
    // Before any anchor
    return null;
  }

  // Sort by video_ms ascending; tie-break on equal video_ms using KIND_TIEBREAK_PRIORITY
  eligible.sort((a, b) => {
    const diff = Number(a.video_ms) - Number(b.video_ms);
    if (diff !== 0) return diff;
    const prioA = KIND_TIEBREAK_PRIORITY[a.kind] || 0;
    const prioB = KIND_TIEBREAK_PRIORITY[b.kind] || 0;
    return prioA - prioB;
  });

  // The latest anchor at or before videoMs is the last in sorted order
  const latest = eligible[eligible.length - 1];

  // If the latest anchor is a period_end, we are in the gap between periods -> null
  if (latest.kind === "period_end") {
    return null;
  }

  // For kickoff and resume anchors, compute elapsed period time
  const elapsedInSegment = videoMs - Number(latest.video_ms);
  return Number(latest.period_ms) + elapsedInSegment;
}
