// apps/web/lib/qa/qa-passed.ts
/**
 * Pure QA-passed eligibility rule (Pack §2.6):
 * "QA-passed means one named human other than the author accepted (or wrote) this revision"
 *
 * Reused identically by both `freeze` (event_snapshot) and `signoff` (queue_empty checklist).
 */

import { createHash } from "node:crypto";

export interface QaRevisionInput {
  id: number;
  annotation_id: number;
  rev: number;
  state: string;
  term_code: string;
  side: string;
  video_ms: number;
  period: number | null;
  period_ms: number | null;
  qualifiers: Record<string, any>;
  participants: Record<string, any>;
  created_by: number | null;
  supersedes: number | null;
}

export interface QaAnnotationInput {
  id: number;
  origin: string;
  pass_id: number;
  created_by: number | null;
}

export interface QaDecisionInput {
  decision: string;
  decided_by: number | null;
}

/**
 * Pure predicate implementing Pack §2.6:
 * "QA-passed means one named human other than the author accepted (or wrote) this revision"
 */
export function isQaPassed(
  revision: QaRevisionInput,
  latestDecision: QaDecisionInput | null | undefined,
  annotation: QaAnnotationInput
): boolean {
  if (annotation.origin !== "human") return false;
  if (revision.state !== "active") return false;

  // Case 1: A named human other than the revision author accepted this revision
  if (
    latestDecision &&
    latestDecision.decision === "accept" &&
    latestDecision.decided_by !== null &&
    latestDecision.decided_by !== undefined &&
    latestDecision.decided_by !== revision.created_by
  ) {
    return true;
  }

  // Case 2: A named human other than the original annotation author wrote this corrected revision
  // (provided no subsequent reject/uncertain/escalate decision overrides it)
  if (
    revision.supersedes !== null &&
    revision.created_by !== null &&
    revision.created_by !== undefined &&
    revision.created_by !== annotation.created_by &&
    (!latestDecision || latestDecision.decision === "accept")
  ) {
    return true;
  }

  return false;
}

/**
 * Canonical SHA-256 over deterministic sorted-key serialization of QA-passed revisions.
 * Reproducible: identical inputs always produce identical content_sha256; any correction changes it.
 */
export function canonicalSnapshotDigest(input: {
  match_id: number;
  rule: string;
  revisions: Array<{
    revision_id: number;
    annotation_id: number;
    rev: number;
    term_code: string;
    side: string;
    video_ms: number;
    period: number | null;
    period_ms: number | null;
    qualifiers: Record<string, any>;
    participants: Record<string, any>;
  }>;
}): string {
  const canonicalize = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(canonicalize);
    if (val !== null && typeof val === "object") {
      const sorted: Record<string, unknown> = Object.create(null);
      for (const k of Object.keys(val as Record<string, unknown>).sort()) {
        sorted[k] = canonicalize((val as Record<string, unknown>)[k]);
      }
      return sorted;
    }
    return val;
  };
  const json = JSON.stringify(canonicalize(input));
  return createHash("sha256").update(json).digest("hex");
}
