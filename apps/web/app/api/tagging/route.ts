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
} from "../../../lib/tagging/store.ts";

// Standard read roles per Pack §4.1: annotator, qa_lead, analyst, admin
const READ_ROLES: Role[] = ["annotator", "qa_lead", "analyst", "admin"];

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
      const rawId = searchParams.get("id");
      const id = parseInt(rawId || "", 10);
      if (!id || isNaN(id)) {
        return apiError("invalid_request", 400, "معرف المباراة مطلوب");
      }
      const res = await getMatchDetail(club, id);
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
      const rawId = searchParams.get("id");
      const id = parseInt(rawId || "", 10);
      if (!id || isNaN(id)) {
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
      const rawMatchId = searchParams.get("match");
      const matchId = parseInt(rawMatchId || "", 10);
      if (!matchId || isNaN(matchId)) {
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
      const rawAnnId = searchParams.get("ann");
      const annId = parseInt(rawAnnId || "", 10);
      if (!annId || isNaN(annId)) {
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
      const rawPassId = searchParams.get("pass");
      const passId = parseInt(rawPassId || "", 10);
      if (!passId || isNaN(passId)) {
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

export const POST = wrapRoute(null, async ({ op, club, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 3)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});
