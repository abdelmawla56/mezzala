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
  postQaDecide,
  postQaCorrect,
  postQaRule,
  postQaToleranceSet,
  postQaCountingAssign,
  postQaAgreement,
  postQaSign,
  postQaReopen,
  postQaFreeze,
  postQaPolicyPropose,
  postQaPolicySign,
  postQaRun,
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
 * - decide, correct: annotator, qa_lead, analyst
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
  rule: ["qa_lead"],
  tolerance_set: ["qa_lead"],
  counting_assign: ["qa_lead"],
  agreement: ["qa_lead"],
  sign: ["qa_lead"],
  reopen: ["qa_lead"],
  freeze: ["qa_lead"],
  policy_propose: ["qa_lead", "admin"],
  policy_sign: ["qa_lead", "admin"],
  run: ["qa_lead", "analyst", "admin"],
};

function parseOptionalPositiveInt(raw: string | null): { value?: number; invalid?: boolean } {
  if (raw === null) return { value: undefined };
  if (!/^[1-9]\d*$/.test(raw)) return { invalid: true };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > 2147483647) return { invalid: true };
  return { value: n };
}

export const GET = wrapRoute(null, async ({ op, club, user, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  const allowedRoles = Object.hasOwn(GET_ROLES, op) ? GET_ROLES[op] : undefined;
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
      const matchParam = searchParams.get("match_id") ?? searchParams.get("match");
      const parsed = parseOptionalPositiveInt(matchParam);
      if (parsed.invalid) return apiError("invalid_request", 400, "معرف المباراة غير صالح");
      result = await getQaAdjudications(club, user.id, parsed.value);
      break;
    }

    case "policy": {
      result = await getQaPolicy(club);
      break;
    }

    case "sources": {
      const matchParam = searchParams.get("match_id") ?? searchParams.get("match");
      const parsed = parseOptionalPositiveInt(matchParam);
      if (parsed.invalid) return apiError("invalid_request", 400, "معرف المباراة غير صالح");
      result = await getQaSources(club, parsed.value);
      break;
    }

    case "agreement": {
      const matchParam = searchParams.get("match_id") ?? searchParams.get("match");
      const parsed = parseOptionalPositiveInt(matchParam);
      if (parsed.invalid) return apiError("invalid_request", 400, "معرف المباراة غير صالح");
      result = await getQaAgreement(club, parsed.value);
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
      const runParam = searchParams.get("run_id") ?? searchParams.get("id");
      const matchParam = searchParams.get("match_id") ?? searchParams.get("match");
      const parsedRun = parseOptionalPositiveInt(runParam);
      const parsedMatch = parseOptionalPositiveInt(matchParam);
      if (parsedRun.invalid || parsedMatch.invalid) {
        return apiError("invalid_request", 400, "معرف التشغيل أو المباراة غير صالح");
      }
      result = await getQaRun(club, parsedRun.value, parsedMatch.value);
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

  const allowedRoles = Object.hasOwn(POST_ROLES, op) ? POST_ROLES[op] : undefined;
  if (!allowedRoles) {
    return apiError("unknown_op", 400, `العملية ${op} غير مدعومة`);
  }

  if (!allowedRoles.includes(user.role)) {
    return apiError("forbidden", 403, "غير مصرح لهذه الصلاحية بتنفيذ هذه العملية");
  }

  // Bulk accept is AI-only (Phase 4b-1 rejects any bulk parameter with 400)
  if (body && body.bulk !== undefined && body.bulk !== false) {
    return apiError("bulk_ai_only", 400, "الموافقة الجماعية متاحة لنتائج الذكاء الاصطناعي فقط");
  }

  let result;
  switch (op) {
    case "decide":
      result = await postQaDecide(club, user.id, user.role, body || {});
      break;
    case "correct":
      result = await postQaCorrect(club, user.id, user.role, body || {});
      break;
    case "rule":
      result = await postQaRule(club, user.id, user.role, body || {});
      break;
    case "tolerance_set":
      result = await postQaToleranceSet(club, user.id, user.role, body || {});
      break;
    case "counting_assign":
      result = await postQaCountingAssign(club, user.id, user.role, body || {});
      break;
    case "agreement":
      result = await postQaAgreement(club, user.id, user.role, body || {});
      break;
    case "sign":
      result = await postQaSign(club, user.id, user.role, body || {});
      break;
    case "reopen":
      result = await postQaReopen(club, user.id, user.role, body || {});
      break;
    case "freeze":
      result = await postQaFreeze(club, user.id, user.role, body || {});
      break;
    case "policy_propose":
      result = await postQaPolicyPropose(club, user.id, user.role, body || {});
      break;
    case "policy_sign":
      result = await postQaPolicySign(club, user.id, user.role, body || {});
      break;
    case "run":
      result = await postQaRun(club, user.id, user.role, body || {});
      break;
    default:
      return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
  }

  if (result.status !== 200) {
    return apiError(
      result.error || "error",
      result.status,
      result.error_ar,
      result.problems ? { problems: result.problems } : undefined
    );
  }

  return apiResponse(result.data);
});
