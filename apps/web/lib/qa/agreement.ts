// apps/web/lib/qa/agreement.ts
/**
 * Pure Agreement Matcher implementing Pack section:
 * "Matching two taggers, or AI against a human"
 *
 * Limitations per Pack:
 * - Outcome-only Cohen's kappa (no per-qualifier kappa)
 * - One tolerance (time_ms, dist_m) for all terms
 * - Intervals excluded (events only)
 * - No confidence intervals
 */

export const MATCHER_VERSION = "mz-matcher-v1";

export interface AgreementEvent {
  annotation_id: number;
  revision_id: number;
  kind: string; // 'event' | 'interval'
  term_code: string;
  side: string;
  video_ms: number;
  x?: number | null;
  y?: number | null;
  outcome?: string | null;
}

export interface AgreementTolerance {
  time_ms: number;
  dist_m: number;
}

export interface AgreementResult {
  matcher_version: string;
  limitations: string[];
  counts: {
    pass_a_events: number;
    pass_b_events: number;
    intervals_excluded_a: number;
    intervals_excluded_b: number;
    matched: number;
    misses: number; // in A, not matched in B
    extras: number; // in B, not matched in A
  };
  outcome_agreement: {
    exact_matches: number;
    observed_agreement: number;
    kappa: number;
  };
  matched_pairs: Array<{ a_annotation_id: number; b_annotation_id: number; dt_ms: number }>;
  miss_ids: number[];
  extra_ids: number[];
}

export function matchPasses(
  eventsA: AgreementEvent[],
  eventsB: AgreementEvent[],
  tolerance: AgreementTolerance
): AgreementResult {
  const aEvents = eventsA
    .filter((e) => e.kind !== "interval")
    .sort((x, y) => x.video_ms - y.video_ms || x.annotation_id - y.annotation_id);
  const bEvents = eventsB
    .filter((e) => e.kind !== "interval")
    .sort((x, y) => x.video_ms - y.video_ms || x.annotation_id - y.annotation_id);

  const intervalsExcludedA = eventsA.length - aEvents.length;
  const intervalsExcludedB = eventsB.length - bEvents.length;

  const usedB = new Set<number>();
  const matchedPairs: Array<{ a_annotation_id: number; b_annotation_id: number; dt_ms: number; aOut: string; bOut: string }> = [];
  const missIds: number[] = [];

  let bStart = 0;
  for (const a of aEvents) {
    while (bStart < bEvents.length && bEvents[bStart].video_ms < a.video_ms - tolerance.time_ms) {
      bStart++;
    }
    let bestIdx = -1;
    let bestDt = Infinity;

    for (let i = bStart; i < bEvents.length; i++) {
      const b = bEvents[i];
      if (b.video_ms > a.video_ms + tolerance.time_ms) break;
      if (usedB.has(i)) continue;
      if (a.term_code !== b.term_code || a.side !== b.side) continue;

      const dt = Math.abs(a.video_ms - b.video_ms);
      if (dt > tolerance.time_ms) continue;

      if (
        a.x !== null && a.x !== undefined && a.y !== null && a.y !== undefined &&
        b.x !== null && b.x !== undefined && b.y !== null && b.y !== undefined
      ) {
        const dist = Math.hypot(Number(a.x) - Number(b.x), Number(a.y) - Number(b.y));
        if (dist > tolerance.dist_m) continue;
      }

      if (dt < bestDt) {
        bestDt = dt;
        bestIdx = i;
      }
    }

    if (bestIdx >= 0) {
      usedB.add(bestIdx);
      const b = bEvents[bestIdx];
      matchedPairs.push({
        a_annotation_id: a.annotation_id,
        b_annotation_id: b.annotation_id,
        dt_ms: bestDt,
        aOut: String(a.outcome ?? "none"),
        bOut: String(b.outcome ?? "none"),
      });
    } else {
      missIds.push(a.annotation_id);
    }
  }

  const extraIds: number[] = [];
  for (let i = 0; i < bEvents.length; i++) {
    if (!usedB.has(i)) extraIds.push(bEvents[i].annotation_id);
  }

  // Outcome-only Cohen's kappa over matched pairs
  const n = matchedPairs.length;
  let exactMatches = 0;
  let po = 0;
  let kappa = 0;

  if (n > 0) {
    const countsA = new Map<string, number>();
    const countsB = new Map<string, number>();
    const categories = new Set<string>();

    for (const p of matchedPairs) {
      if (p.aOut === p.bOut) exactMatches++;
      countsA.set(p.aOut, (countsA.get(p.aOut) ?? 0) + 1);
      countsB.set(p.bOut, (countsB.get(p.bOut) ?? 0) + 1);
      categories.add(p.aOut);
      categories.add(p.bOut);
    }

    po = exactMatches / n;
    let pe = 0;
    for (const cat of categories) {
      pe += ((countsA.get(cat) ?? 0) / n) * ((countsB.get(cat) ?? 0) / n);
    }
    kappa = pe === 1 ? (po === 1 ? 1 : 0) : (po - pe) / (1 - pe);
  }

  return {
    matcher_version: MATCHER_VERSION,
    limitations: ["outcome_only_kappa", "single_tolerance_all_terms", "intervals_excluded", "no_confidence_intervals"],
    counts: {
      pass_a_events: aEvents.length,
      pass_b_events: bEvents.length,
      intervals_excluded_a: intervalsExcludedA,
      intervals_excluded_b: intervalsExcludedB,
      matched: matchedPairs.length,
      misses: missIds.length,
      extras: extraIds.length,
    },
    outcome_agreement: {
      exact_matches: exactMatches,
      observed_agreement: Number(po.toFixed(6)),
      kappa: Number(kappa.toFixed(6)),
    },
    matched_pairs: matchedPairs.map(({ a_annotation_id, b_annotation_id, dt_ms }) => ({
      a_annotation_id,
      b_annotation_id,
      dt_ms,
    })),
    miss_ids: missIds,
    extra_ids: extraIds,
  };
}
