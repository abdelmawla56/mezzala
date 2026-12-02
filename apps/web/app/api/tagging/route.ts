// apps/web/app/api/tagging/route.ts
/**
 * /api/tagging
 * Implements MEZZALA Developer Pack §4.1: Tagging API
 * GET operations: matches, match, teams, squad, pass, annotations, history,
 * model_rows, templates, taggers, assignments, progress, profile.
 * Server-side enforcement of Allowed Roles per Pack Table 4.1.
 */

import { wrapRoute, apiResponse, apiError, type Role } from "../../../lib/tg/core.ts";
import {
  getMatches,
  getMatchDetail,
  getTeams,
  getSquad,
  getPass,
  getAnnotations,
  getAnnotationHistory,
  getModelRows,
  getTemplates,
  getTaggers,
  getAssignments,
  getProgress,
  getProfile,
  saveMatch,
  addTeam,
  saveLineup,
  setMinors,
  addTimeline,
  withdrawTimeline,
  setDirection,
  saveSync,
  openPass,
  annotate,
  annotateBatch,
  reviseAnnotation,
  declareCoverage,
  submitPass,
  abandonPass,
  saveTemplate,
  freezeTaxonomy,
  createInvite,
  assignWork,
  unassignWork,
  setProfileNote,
} from "../../../lib/tagging/store.ts";

// Standard read roles per Pack §4.1: annotator, qa_lead, analyst, admin
const READ_ROLES: Role[] = ["annotator", "qa_lead", "analyst", "admin"];

function parsePositiveInt(raw: string | null): number | null {
  if (!raw || !/^[1-9]\d*$/.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n > 2147483647) return null;
  return n;
}

export const GET = wrapRoute(null, async ({ op, club, user, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  switch (op) {
    // 1. matches (default): TG-01 match list
    // Pack §4.1: Allowed roles: read (annotator, qa_lead, analyst, admin)
    case "matches": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const data = await getMatches(club, user.id, user.role);
      return apiResponse(data);
    }

    // 2. match&id=: TG-02…05 detail
    // Pack §4.1: Allowed roles: read
    case "match": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const id = parsePositiveInt(searchParams.get("id"));
      if (!id) {
        return apiError("invalid_request", 400, "معرف المباراة مطلوب");
      }
      const res = await getMatchDetail(club, id, user.id);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    // 3. teams: Teams of the tenant
    // Pack §4.1: Allowed roles: read
    case "teams": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const data = await getTeams(club);
      return apiResponse(data);
    }

    // 4. squad: Squad for lineup import
    // Pack §4.1: Allowed roles: read
    case "squad": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const rawTeamId = searchParams.get("team_id");
      const teamId = rawTeamId ? parseInt(rawTeamId, 10) : undefined;
      const data = await getSquad(club, teamId);
      return apiResponse(data);
    }

    // 5. pass&id=: Workspace payload for one pass
    // Pack §4.1: Allowed roles: pass owner; others unless they hold a blind pass on the match; tagging roles or admin
    case "pass": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const id = parsePositiveInt(searchParams.get("id"));
      if (!id) {
        return apiError("invalid_request", 400, "معرف الوسم مطلوب");
      }
      const res = await getPass(club, id, user.id, user.role);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    // 6. annotations&match=: Event list
    // Pack §4.1: Allowed roles: read. qa_lead sees all passes, others only their own
    case "annotations": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const matchId = parsePositiveInt(searchParams.get("match"));
      if (!matchId) {
        return apiError("invalid_request", 400, "معرف المباراة مطلوب");
      }
      const res = await getAnnotations(club, matchId, user.id, user.role);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    // 7. history&ann=: Revisions and QA decisions of one annotation
    // Pack §4.1: Allowed roles: as pass read; model events hidden from blind holders
    case "history": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const annId = parsePositiveInt(searchParams.get("ann"));
      if (!annId) {
        return apiError("invalid_request", 400, "معرف الحدث مطلوب");
      }
      const res = await getAnnotationHistory(club, annId, user.id, user.role);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    // 8. model_rows&pass=: Model proposals for a non-blind pass; sets saw_model_output
    // Pack §4.1: Allowed roles: pass owner only. Refuses blind passes
    case "model_rows": {
      const passId = parsePositiveInt(searchParams.get("pass"));
      if (!passId) {
        return apiError("invalid_request", 400, "معرف الوسم مطلوب");
      }
      const res = await getModelRows(club, passId, user.id);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    // 9. templates: Templates and taxonomy payload
    // Pack §4.1: Allowed roles: read. can_edit for qa_lead
    case "templates": {
      if (!READ_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const data = await getTemplates(club, user.role);
      return apiResponse(data);
    }

    // 10. taggers: Taggers and invites
    // Pack §4.1: Allowed roles: qa_lead, admin
    case "taggers": {
      if (!["qa_lead", "admin"].includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const data = await getTaggers(club);
      return apiResponse(data);
    }

    // 11. assignments: Assignments, workload hours
    // Pack §4.1: Allowed roles: qa_lead
    case "assignments": {
      if (user.role !== "qa_lead") {
        return apiError("forbidden", 403);
      }
      const data = await getAssignments(club);
      return apiResponse(data);
    }

    // 12. progress: Per-match pipeline progress and blockers
    // Pack §4.1: Allowed roles: qa_lead, admin, analyst
    case "progress": {
      if (!["qa_lead", "admin", "analyst"].includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const data = await getProgress(club);
      return apiResponse(data);
    }

    // 13. profile&user=: Tagger profile, events/hour, correction rate
    // Pack §4.1: Allowed roles: qa_lead, or the tagger themselves
    case "profile": {
      const rawUser = searchParams.get("user");
      const targetUserId = rawUser ? parseInt(rawUser, 10) : user.id;
      if (!targetUserId || isNaN(targetUserId)) {
        return apiError("invalid_request", 400, "معرف المستخدم مطلوب");
      }
      if (user.role !== "qa_lead" && user.id !== targetUserId) {
        return apiError("forbidden", 403);
      }
      const res = await getProfile(club, targetUserId, user.id, user.role);
      if (res.error) {
        return apiError(res.error, res.status, res.error_ar);
      }
      return apiResponse(res.data);
    }

    default:
      return apiError("unknown_op", 400, `العملية ${op} غير معروفة`, { op, club });
  }
});

// Setup roles per Pack Table 4.1: qa_lead, analyst, admin
const SETUP_ROLES: Role[] = ["qa_lead", "analyst", "admin"];

export const POST = wrapRoute(null, async ({ op, club, user, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Setup operations per Pack Table 4.1: qa_lead, analyst, admin
  const SETUP_OPS = [
    "match.save",
    "team.add",
    "lineup.save",
    "minors.set",
    "timeline.add",
    "timeline.withdraw",
    "direction.set",
    "sync.save",
  ];
  if (SETUP_OPS.includes(op)) {
    if (!["qa_lead", "analyst", "admin"].includes(user.role)) {
      return apiError("forbidden", 403);
    }
  }

  // Pass flow operations per Pack Table 4.1: annotator, qa_lead, analyst
  const PASS_FLOW_OPS = ["pass.open", "annotate", "annotate.batch", "revise", "coverage.declare", "pass.submit", "pass.abandon"];
  if (PASS_FLOW_OPS.includes(op)) {
    if (!["annotator", "qa_lead", "analyst"].includes(user.role)) {
      return apiError("forbidden", 403);
    }
  }

  // Admin/QA operations per Pack Table 4.1:
  // template.save, taxonomy.freeze, assign, unassign, profile.note -> qa_lead only
  const QA_LEAD_OPS = ["template.save", "taxonomy.freeze", "assign", "unassign", "profile.note"];
  if (QA_LEAD_OPS.includes(op)) {
    if (user.role !== "qa_lead") {
      return apiError("forbidden", 403);
    }
  }

  // invite -> qa_lead, admin
  if (op === "invite") {
    if (!["qa_lead", "admin"].includes(user.role)) {
      return apiError("forbidden", 403);
    }
  }

  switch (op) {
    case "match.save": {
      const res = await saveMatch(club, user.id, body || {});
      if (res.error) {
        return apiError(
          res.error,
          res.status,
          res.error_ar,
          (res as any).conflict_match_id ? { conflict_match_id: (res as any).conflict_match_id } : {}
        );
      }
      return apiResponse(res.data);
    }
    case "team.add": {
      const res = await addTeam(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "lineup.save": {
      const res = await saveLineup(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "minors.set": {
      const res = await setMinors(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "timeline.add": {
      const res = await addTimeline(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "timeline.withdraw": {
      const res = await withdrawTimeline(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "direction.set": {
      const res = await setDirection(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "sync.save": {
      const res = await saveSync(club, user.id, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    // ── Phase 3b Pass Flow Operations ────────────────────────────
    case "pass.open": {
      const res = await openPass(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "annotate": {
      const res = await annotate(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "annotate.batch": {
      const res = await annotateBatch(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "revise": {
      const res = await reviseAnnotation(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "coverage.declare": {
      const res = await declareCoverage(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "pass.submit": {
      const res = await submitPass(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "pass.abandon": {
      const res = await abandonPass(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    // ── Phase 3c Admin Operations ────────────────────────────────
    case "template.save": {
      const res = await saveTemplate(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "taxonomy.freeze": {
      const res = await freezeTaxonomy(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "invite": {
      const res = await createInvite(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "assign": {
      const res = await assignWork(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "unassign": {
      const res = await unassignWork(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    case "profile.note": {
      const res = await setProfileNote(club, user.id, user.role, body || {});
      if (res.error) return apiError(res.error, res.status, res.error_ar);
      return apiResponse(res.data);
    }
    default:
      return apiError("unknown_op", 400, `العملية ${op} غير معروفة`, { op, club });
  }
});
