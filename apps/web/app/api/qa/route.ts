// apps/web/app/api/qa/route.ts
/**
 * /api/qa
 * Implements Pack §4.2: QA Review, Decisions, Tolerances, Signoffs, Snapshots.
 * Enforces Table 4.2 role permissions strictly per op (no route-level blanket blocking).
 */

import { wrapRoute, apiResponse, apiError, type Role } from "../../../lib/tg/core.ts";
import {
  getQaHome,
  getQaQueue,
  getQaItem,
  getQaAdjudications,
  getQaPolicy,
  getQaSources,
  getQaAgreement,
  getQaSignoff,
  getQaSnapshot,
  getQaRun,
} from "../../../lib/qa/store.ts";

/**
 * Table 4.2 Role Matrix for QA Operations:
 *
 * GET:
 * - home: annotator, qa_lead, analyst, admin
 * - queue, item, adjudications: annotator, qa_lead, analyst
 * - policy, sources: qa_lead, admin
 * - agreement: qa_lead
 * - signoff, snapshot: qa_lead, analyst, admin
 * - run: annotator, qa_lead, analyst, admin
 *
 * POST:
 * - decide, correct: annotator, qa_lead, analyst (Phase 4b: returns 501 for now)
 * - run: qa_lead, analyst, admin, annotator (returns 501 until engine is specified)
 */
const GET_ROLES: Record<string, Role[]> = {
  home: ["annotator", "qa_lead", "analyst", "admin"],
  queue: ["annotator", "qa_lead", "analyst"],
  item: ["annotator", "qa_lead", "analyst"],
  adjudications: ["annotator", "qa_lead", "analyst"],
  policy: ["qa_lead", "admin"],
  sources: ["qa_lead", "admin"],
  agreement: ["qa_lead"],
  signoff: ["qa_lead", "analyst", "admin"],
  snapshot: ["qa_lead", "analyst", "admin"],
  run: ["annotator", "qa_lead", "analyst", "admin"],
};

const POST_ROLES: Record<string, Role[]> = {
  decide: ["annotator", "qa_lead", "analyst"],
  correct: ["annotator", "qa_lead", "analyst"],
  run: ["annotator", "qa_lead", "analyst", "admin"],
};

export const GET = wrapRoute(null, async ({ op, club, user, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  const allowedRoles = GET_ROLES[op];
  if (!allowedRoles) {
    return apiError("unknown_op", 400, `العملية ${op} غير مدعومة`);
  }

  if (!allowedRoles.includes(user.role)) {
    return apiError("forbidden", 403, "غير مصرح لهذه الصلاحية بتنفيذ هذه العملية");
  }

  let result;
  switch (op) {
    case "home": {
      result = await getQaHome(club, user.id);
      break;
    }

    case "queue": {
      const matchId = Number(searchParams.get("match_id") || searchParams.get("match"));
      result = await getQaQueue(club, user.id, user.role, matchId);
      break;
    }

    case "item": {
      const itemId = Number(
        searchParams.get("item_id") || searchParams.get("id") || searchParams.get("annotation_id")
      );
      result = await getQaItem(club, user.id, itemId);
      break;
    }

    case "adjudications": {
      const matchParam = searchParams.get("match_id") || searchParams.get("match");
      const matchId = matchParam ? Number(matchParam) : undefined;
      result = await getQaAdjudications(club, matchId);
      break;
    }

    case "policy": {
      result = await getQaPolicy(club);
      break;
    }

    case "sources": {
      const matchParam = searchParams.get("match_id") || searchParams.get("match");
      const matchId = matchParam ? Number(matchParam) : undefined;
      result = await getQaSources(club, matchId);
      break;
    }

    case "agreement": {
      const matchParam = searchParams.get("match_id") || searchParams.get("match");
      const matchId = matchParam ? Number(matchParam) : undefined;
      result = await getQaAgreement(club, matchId);
      break;
    }

    case "signoff": {
      const matchId = Number(searchParams.get("match_id") || searchParams.get("match"));
      result = await getQaSignoff(club, matchId);
      break;
    }

    case "snapshot": {
      const matchParam = searchParams.get("match_id") || searchParams.get("match");
      const snapParam = searchParams.get("snapshot_id") || searchParams.get("id");
      const matchId = matchParam ? Number(matchParam) : 0;
      const snapshotId = snapParam ? Number(snapParam) : undefined;
      result = await getQaSnapshot(club, matchId, snapshotId);
      break;
    }

    case "run": {
      const runId = Number(searchParams.get("run_id") || searchParams.get("id"));
      result = await getQaRun(club, runId);
      break;
    }

    default:
      return apiError("unknown_op", 400);
  }

  if (result.status !== 200) {
    return apiError(result.error || "error", result.status, result.error_ar);
  }

  return apiResponse(result.data);
});

export const POST = wrapRoute(null, async ({ op, club, user, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  const allowedRoles = POST_ROLES[op];
  if (!allowedRoles) {
    return apiError("unknown_op", 400, `العملية ${op} غير مدعومة`);
  }

  if (!allowedRoles.includes(user.role)) {
    return apiError("forbidden", 403, "غير مصرح لهذه الصلاحية بتنفيذ هذه العملية");
  }

  // Phase 4a: POST ops (run, decide, correct) return 501 until Phase 4b / engine integration
  if (op === "run") {
    return apiError(
      "not_implemented",
      501,
      "تشغيل التحليل يتطلب تحديد محرك التحليل (Analysis Engine) وسيتم تفعيله لاحقاً",
      { op, club }
    );
  }

  if (op === "decide" || op === "correct") {
    return apiError(
      "not_implemented",
      501,
      `عمليات QA التعديلية (${op}) غير متاحة في المرحلة 4a وستفعل في المرحلة 4b`,
      { op, club }
    );
  }

  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});
