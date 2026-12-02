// apps/web/lib/tagging/store.ts
/**
 * Tag Store module implementing MEZZALA Developer Pack §4.1:
 * Database query functions for /api/tagging GET operations under tenant isolation.
 * Every query runs inside withTenant() with forced RLS and defense-in-depth club_id filter.
 */

import { readFileSync } from "node:fs";
import { randomBytes, createHash } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pool from "../db.ts";
import { withTenant, type ClubId } from "../db/with-tenant.ts";
import { ROLES, type Role } from "../tg/core.ts";
import { derive } from "./time.ts";
import { toCanon, COORDS_VERSION, type AttackDirection } from "./coords.ts";
import { ingestJobResultsForMatch } from "../media/store.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TAXONOMY_JSON_PATH = path.resolve(__dirname, "../../data/taxonomy-fields.json");

let cachedTaxonomy: any = null;
function getTaxonomyData() {
  if (!cachedTaxonomy) {
    try {
      cachedTaxonomy = JSON.parse(readFileSync(TAXONOMY_JSON_PATH, "utf8"));
    } catch {
      cachedTaxonomy = { terms: {}, value_sets: {} };
    }
  }
  return cachedTaxonomy;
}

export interface StoreResult<T = any> {
  data?: T;
  error?: string;
  error_ar?: string;
  status: number;
}

/**
 * Re-derives period_ms from video_ms using the active sync anchors.
 * Pack §4.1: "re-derives period_ms from the asset's current sync set (anchors correct without writing revisions)"
 */
export function rederivePeriodMs(
  anchors: Array<{ period: number; kind: string; video_ms: string | number; period_ms: string | number }>,
  videoMs: number,
  fallbackPeriodMs: number,
  period?: number
): number {
  if (!anchors || anchors.length === 0) return fallbackPeriodMs;

  // Filter anchors for the specific period if given
  const periodAnchors = period !== undefined
    ? anchors.filter((a) => a.period === period)
    : anchors;

  // Find the closest preceding anchor in video timeline
  const sorted = [...periodAnchors]
    .filter((a) => Number(a.video_ms) <= videoMs)
    .sort((a, b) => Number(b.video_ms) - Number(a.video_ms));

  if (sorted.length === 0) {
    return fallbackPeriodMs;
  }

  const anchor = sorted[0];
  const deltaVideo = videoMs - Number(anchor.video_ms);
  return Number(anchor.period_ms) + deltaVideo;
}

/**
 * 1. matches: TG-01 match list with video, sync, minors, pass counts, QA queue size, signed, assigned-to-me
 * Pack Citation: §4.1 table, page 75
 */
export async function getMatches(clubId: ClubId, userId: number, userRole: Role) {
  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT m.id,
              m.code,
              m.match_date,
              m.competition,
              m.venue,
              m.status,
              json_build_object('id', ht.id, 'name', ht.name, 'name_ar', ht.name_ar, 'code', ht.code) AS home_team,
              json_build_object('id', at.id, 'name', at.name, 'name_ar', at.name_ar, 'code', at.code) AS away_team,
              EXISTS(SELECT 1 FROM media_asset ma WHERE ma.match_id = m.id AND ma.club_id = $1) AS has_video,
              EXISTS(SELECT 1 FROM sync_set ss WHERE ss.match_id = m.id AND ss.club_id = $1) AS has_sync,
              EXISTS(SELECT 1 FROM tg_minors tm WHERE tm.match_id = m.id AND tm.club_id = $1) AS minors_declared,
              (SELECT count(*)::int FROM tagging_pass tp WHERE tp.match_id = m.id AND tp.club_id = $1) AS pass_count,
              (SELECT count(*)::int FROM annotation a WHERE a.match_id = m.id AND a.club_id = $1) AS qa_queue_size,
              ((SELECT ms.action FROM match_signoff ms WHERE ms.match_id = m.id AND ms.club_id = $1 ORDER BY ms.id DESC LIMIT 1) = 'sign') AS signed,
              EXISTS(SELECT 1 FROM tg_assignment ta WHERE ta.match_id = m.id AND ta.user_id = $2 AND ta.club_id = $1) AS assigned_to_me
         FROM tg_match m
         LEFT JOIN tg_team ht ON ht.id = m.home_team_id
         LEFT JOIN tg_team at ON at.id = m.away_team_id
        WHERE m.club_id = $1
        ORDER BY m.match_date DESC NULLS LAST, m.id DESC`,
      [clubId, userId]
    );
    return res.rows;
  });
}

/**
 * 2. match&id=: TG-02…05 detail: lineups, minors, timeline, directions, assets, passes, rights, templates, assignments
 * Pack Citation: §4.1 table, page 75
 */
export async function getMatchDetail(clubId: ClubId, matchId: number, userId?: number): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const matchRes = await c.query(
      `SELECT m.*,
              json_build_object('id', ht.id, 'name', ht.name, 'name_ar', ht.name_ar, 'code', ht.code) AS home_team,
              json_build_object('id', at.id, 'name', at.name, 'name_ar', at.name_ar, 'code', at.code) AS away_team
         FROM tg_match m
         LEFT JOIN tg_team ht ON ht.id = m.home_team_id
         LEFT JOIN tg_team at ON at.id = m.away_team_id
        WHERE m.id = $1 AND m.club_id = $2`,
      [matchId, clubId]
    );

    if (matchRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const match = matchRes.rows[0];

    const lineups = await c.query(
      `SELECT * FROM tg_lineup
        WHERE match_id = $1 AND club_id = $2
          AND (side, version) IN (
            SELECT side, MAX(version) FROM tg_lineup WHERE match_id = $1 AND club_id = $2 GROUP BY side
          )
        ORDER BY side, starter DESC, shirt`,
      [matchId, clubId]
    );
    const minors = await c.query(`SELECT * FROM tg_minors WHERE match_id = $1 AND club_id = $2`, [matchId, clubId]);
    const timeline = await c.query(
      `SELECT * FROM tg_timeline
        WHERE match_id = $1
          AND club_id = $2
          AND withdrawn = false
          AND id NOT IN (
            SELECT COALESCE((data->>'withdrawn_id')::bigint, 0)
              FROM tg_timeline
             WHERE match_id = $1 AND club_id = $2 AND withdrawn = true
          )
        ORDER BY period, period_ms`,
      [matchId, clubId]
    );
    const directions = await c.query(`SELECT * FROM tg_direction WHERE match_id = $1 AND club_id = $2 ORDER BY period`, [matchId, clubId]);
    const assets = await ingestJobResultsForMatch(c, clubId, matchId, null);
    let isBlindHolder = false;
    if (userId !== undefined) {
      const blindCheck = await c.query(
        `SELECT 1 FROM tagging_pass
          WHERE match_id = $1 AND club_id = $2 AND user_id = $3
            AND (blind = true OR purpose = 'blind_second')
          LIMIT 1`,
        [matchId, clubId, userId]
      );
      isBlindHolder = blindCheck.rows.length > 0;
    }
    const passes = isBlindHolder
      ? await c.query(
          `SELECT * FROM tagging_pass WHERE match_id = $1 AND club_id = $2 AND user_id = $3 ORDER BY id`,
          [matchId, clubId, userId]
        )
      : await c.query(
          `SELECT * FROM tagging_pass WHERE match_id = $1 AND club_id = $2 ORDER BY id`,
          [matchId, clubId]
        );
    const rights = await c.query(`SELECT * FROM rights_record WHERE match_id = $1 AND club_id = $2 ORDER BY id`, [matchId, clubId]);
    const templates = await c.query(`SELECT * FROM tag_template WHERE club_id = $1 ORDER BY id`, [clubId]);
    const assignments = await c.query(`SELECT * FROM tg_assignment WHERE match_id = $1 AND club_id = $2 ORDER BY id`, [matchId, clubId]);

    const syncSet = await c.query(
      `SELECT * FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1`,
      [matchId, clubId]
    );
    let sync = null;
    if (syncSet.rows.length > 0) {
      const anchors = await c.query(
        `SELECT * FROM sync_anchor WHERE sync_set_id = $1 AND club_id = $2 ORDER BY period, video_ms ASC`,
        [syncSet.rows[0].id, clubId]
      );
      sync = {
        ...syncSet.rows[0],
        anchors: anchors.rows,
      };
    }

    return {
      status: 200,
      data: {
        match,
        lineups: lineups.rows,
        minors: minors.rows,
        timeline: timeline.rows,
        directions: directions.rows,
        sync,
        assets,
        passes: passes.rows,
        rights: rights.rows,
        templates: templates.rows,
        assignments: assignments.rows,
      },
    };
  });
}

/**
 * 3. teams: Teams of the tenant
 * Pack Citation: §4.1 table, page 75
 */
export async function getTeams(clubId: ClubId) {
  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT id, club_id, code, name, name_ar, is_tenant_team
         FROM tg_team
        WHERE club_id = $1
        ORDER BY name ASC`,
      [clubId]
    );
    return res.rows;
  });
}

/**
 * 4. squad: Squad for lineup import (register → bundle roster; synthetic in TEST-000)
 * Pack Citation: §4.1 table, page 75
 */
export async function getSquad(clubId: ClubId, teamId?: number) {
  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT id, club_id, user_id, code, name, name_ar, shirt, position
         FROM squad_member
        WHERE club_id = $1
        ORDER BY shirt ASC NULLS LAST, name ASC`,
      [clubId]
    );
    return res.rows;
  });
}

/**
 * 5. pass&id=: Workspace payload for one pass
 * Allowed roles: pass owner; others unless they hold a blind pass on the match; tagging roles or admin
 * Pack Citation: §4.1 table, page 75
 */
export async function getPass(
  clubId: ClubId,
  passId: number,
  userId: number,
  userRole: Role
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const passRes = await c.query(
      `SELECT tp.*,
              u.name AS tagger_name,
              u.name_ar AS tagger_name_ar,
              m.code AS match_code
         FROM tagging_pass tp
         JOIN tg_match m ON m.id = tp.match_id
         JOIN users u ON u.id = tp.user_id
        WHERE tp.id = $1 AND tp.club_id = $2`,
      [passId, clubId]
    );

    if (passRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    }

    const pass = passRes.rows[0];

    // Blindness rule:
    // If the requesting user holds a blind pass on this same match, and is NOT the pass owner,
    // they cannot read other passes!
    if (userId !== pass.user_id) {
      const blindCheck = await c.query(
        `SELECT 1 FROM tagging_pass
          WHERE match_id = $1
            AND user_id = $2
            AND club_id = $3
            AND (blind = true OR purpose = 'blind_second')
            AND status = 'open'`,
        [pass.match_id, userId, clubId]
      );
      if (blindCheck.rows.length > 0) {
        return {
          status: 403,
          error: "forbidden",
          error_ar: "غير مصرح (الوسم الأعمى يمنع الاطلاع على وسوم أخرى للمباراة)",
        };
      }
    }

    return { status: 200, data: pass };
  });
}

/**
 * 6. annotations&match=: Event list; qa_lead sees all passes, others only their own.
 * Re-derives period_ms from asset's current sync set (anchors correct without writing revisions).
 * Pack Citation: §4.1 table, page 75
 */
export async function getAnnotations(
  clubId: ClubId,
  matchId: number,
  userId: number,
  userRole: Role
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    // 1. Verify match exists in tenant
    const matchCheck = await c.query(
      "SELECT id FROM tg_match WHERE id = $1 AND club_id = $2",
      [matchId, clubId]
    );
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 2. Fetch sync anchors for the latest sync_set for dynamic period_ms re-derivation
    const latestSyncRes = await c.query(
      `SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1`,
      [matchId, clubId]
    );
    const latestSyncId = latestSyncRes.rows[0]?.id ?? null;
    const anchorsRes = latestSyncId
      ? await c.query(
          `SELECT period, kind, video_ms, period_ms
             FROM sync_anchor
            WHERE sync_set_id = $1 AND club_id = $2
            ORDER BY period, video_ms ASC`,
          [latestSyncId, clubId]
        )
      : { rows: [] };
    const anchors = anchorsRes.rows;

    // 3. Query current annotations
    // Visibility: qa_lead sees all passes, others only their own
    let query = `
      SELECT vac.*,
             a.pass_id,
             a.created_by AS annotation_author_id,
             tp.user_id AS pass_owner_id
        FROM v_annotation_current vac
        JOIN annotation a ON a.id = vac.annotation_id
        LEFT JOIN tagging_pass tp ON tp.id = a.pass_id
       WHERE a.match_id = $1
         AND a.club_id = $2
    `;
    const params: any[] = [matchId, clubId];

    if (userRole !== "qa_lead") {
      query += " AND (a.created_by = $3 OR tp.user_id = $3)";
      params.push(userId);
    }

    query += " ORDER BY vac.video_ms ASC, vac.annotation_id ASC";

    const res = await c.query(query, params);

    // Re-derive period_ms on the fly from sync anchors per Pack §4.3 (time.ts:14-20)
    // A derive() null stays null (out of play / before kickoff / between periods)
    const annotations = res.rows.map((row) => {
      const derivedPeriodMs = derive(Number(row.video_ms), anchors);
      return {
        ...row,
        period_ms: derivedPeriodMs,
      };
    });

    return { status: 200, data: annotations };
  });
}

/**
 * 7. history&ann=: Revisions and QA decisions of one annotation.
 * Pack Citation: §4.1 table, page 75: "as pass read; model events hidden from blind holders"
 */
export async function getAnnotationHistory(
  clubId: ClubId,
  annotationId: number,
  userId: number,
  userRole: Role
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const annRes = await c.query(
      `SELECT a.*, tp.blind AS pass_is_blind, tp.user_id AS pass_user_id
         FROM annotation a
         LEFT JOIN tagging_pass tp ON tp.id = a.pass_id
        WHERE a.id = $1 AND a.club_id = $2`,
      [annotationId, clubId]
    );

    if (annRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الحدث غير موجود" };
    }

    const ann = annRes.rows[0];

    // Check if user holds a blind pass on this match
    const blindCheck = await c.query(
      `SELECT 1 FROM tagging_pass
        WHERE match_id = $1
          AND user_id = $2
          AND club_id = $3
          AND (blind = true OR purpose = 'blind_second')
          AND status = 'open'`,
      [ann.match_id, userId, clubId]
    );
    const holdsBlindPass = blindCheck.rows.length > 0;

    // If user holds a blind pass and is not author/owner: refused
    if (holdsBlindPass && ann.created_by !== userId && ann.pass_user_id !== userId) {
      return {
        status: 403,
        error: "forbidden",
        error_ar: "غير مصرح لحاملي الوسم الأعمى",
      };
    }

    // Query revisions
    let revQuery = `SELECT * FROM annotation_revision WHERE annotation_id = $1`;
    const revParams: any[] = [annotationId];

    // Model events hidden from blind holders
    if (holdsBlindPass && ann.origin === "model") {
      return {
        status: 403,
        error: "forbidden",
        error_ar: "أحداث النموذج محجوبة عن حاملي الوسم الأعمى",
      };
    }

    revQuery += ` ORDER BY rev ASC`;
    const revs = await c.query(revQuery, revParams);

    const decisions = await c.query(
      `SELECT * FROM qa_decision WHERE annotation_id = $1 AND club_id = $2 ORDER BY id ASC`,
      [annotationId, clubId]
    );

    return {
      status: 200,
      data: {
        annotation: ann,
        revisions: revs.rows,
        decisions: decisions.rows,
      },
    };
  });
}

/**
 * 8. model_rows&pass=: Model proposals for a non-blind pass; sets saw_model_output on first non-blind open.
 * Allowed roles: pass owner only. Refuses blind passes.
 * Pack Citation: §4.1 table, page 75
 */
export async function getModelRows(
  clubId: ClubId,
  passId: number,
  userId: number
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const passRes = await c.query(
      "SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2",
      [passId, clubId]
    );

    if (passRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    }

    const pass = passRes.rows[0];

    // 1. Pass owner only
    if (pass.user_id !== userId) {
      return {
        status: 403,
        error: "forbidden",
        error_ar: "غير مصرح (متاح فقط لمالك الوسم)",
      };
    }

    // 2. Refuses blind passes
    if (pass.blind || pass.purpose === "blind_second") {
      return {
        status: 403,
        error: "forbidden",
        error_ar: "غير مصرح (الوسم الأعمى محجوب عن مخرجات النموذج)",
      };
    }

    // 3. Sets saw_model_output on first non-blind open
    if (!pass.saw_model_output) {
      await c.query(
        "UPDATE tagging_pass SET saw_model_output = true WHERE id = $1 AND club_id = $2",
        [passId, clubId]
      );
    }

    // Fetch model proposals for this pass or match
    const modelRowsRes = await c.query(
      `SELECT vac.*
         FROM v_annotation_current vac
         JOIN annotation a ON a.id = vac.annotation_id
        WHERE a.match_id = $1
          AND a.club_id = $2
          AND a.origin = 'model'
        ORDER BY vac.video_ms ASC`,
      [pass.match_id, clubId]
    );

    return {
      status: 200,
      data: {
        pass_id: passId,
        saw_model_output: true,
        rows: modelRowsRes.rows,
      },
    };
  });
}

/**
 * 9. templates: Templates and taxonomy payload; can_edit for qa_lead.
 * Uses taxonomy-fields.json for term data.
 * Pack Citation: §4.1 table, page 75
 */
export async function getTemplates(clubId: ClubId, userRole: Role) {
  return withTenant(pool, clubId, async (c) => {
    const templatesRes = await c.query(
      `SELECT tt.id,
              tt.club_id,
              tt.name,
              ttv.version,
              ttv.layout_json
         FROM tag_template tt
         LEFT JOIN tag_template_version ttv ON ttv.tag_template_id = tt.id
        WHERE tt.club_id = $1
        ORDER BY tt.id ASC, ttv.version DESC`,
      [clubId]
    );

    const taxonomy = getTaxonomyData();
    const can_edit = userRole === "qa_lead";

    return {
      templates: templatesRes.rows,
      taxonomy,
      can_edit,
    };
  });
}

/**
 * 10. taggers: Taggers and invites
 * Allowed roles: qa_lead, admin
 * Pack Citation: §4.1 table, page 76
 */
export async function getTaggers(clubId: ClubId) {
  return withTenant(pool, clubId, async (c) => {
    const usersRes = await c.query(
      `SELECT u.id, u.email, u.role, u.name, u.name_ar,
              tp.bio, tp.languages, tp.notes
         FROM users u
         LEFT JOIN tagger_profile tp ON tp.user_id = u.id AND tp.club_id = $1
        WHERE u.role IN ('annotator', 'qa_lead', 'analyst')
        ORDER BY u.name ASC`,
      [clubId]
    );

    const invitesRes = await c.query(
      `SELECT id, email, role, expires_at, used, created_at
         FROM tg_invite
        WHERE club_id = $1
        ORDER BY created_at DESC`,
      [clubId]
    );

    return {
      taggers: usersRes.rows,
      invites: invitesRes.rows,
    };
  });
}

/**
 * 11. assignments: Assignments, workload hours (assumed unit hours, store.ts:706)
 * Allowed roles: qa_lead
 * Pack Citation: §4.1 table, page 76
 */
export async function getAssignments(clubId: ClubId) {
  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT ta.id,
              ta.match_id,
              m.code AS match_code,
              m.match_date,
              ta.user_id,
              u.name AS user_name,
              u.email AS user_email,
              ta.role,
              ta.due_date,
              ta.workload_hours,
              ta.created_at
         FROM tg_assignment ta
         JOIN tg_match m ON m.id = ta.match_id
         JOIN users u ON u.id = ta.user_id
        WHERE ta.club_id = $1
        ORDER BY ta.due_date ASC NULLS LAST, ta.id DESC`,
      [clubId]
    );
    return res.rows;
  });
}

/**
 * 12. progress: Per-match pipeline progress and blockers
 * Allowed roles: qa_lead, admin, analyst
 * Pack Citation: §4.1 table, page 76
 */
export async function getProgress(clubId: ClubId) {
  return withTenant(pool, clubId, async (c) => {
    const matchesRes = await c.query(
      `SELECT m.id,
              m.code,
              m.match_date,
              m.status,
              EXISTS(SELECT 1 FROM media_asset ma WHERE ma.match_id = m.id AND ma.club_id = $1) AS has_video,
              EXISTS(SELECT 1 FROM sync_set ss WHERE ss.match_id = m.id AND ss.club_id = $1) AS has_sync,
              EXISTS(SELECT 1 FROM tg_lineup tl WHERE tl.match_id = m.id AND tl.club_id = $1 AND tl.side = 'own') AS has_own_lineup,
              EXISTS(SELECT 1 FROM tg_lineup tl WHERE tl.match_id = m.id AND tl.club_id = $1 AND tl.side = 'opp') AS has_opp_lineup,
              EXISTS(SELECT 1 FROM tg_minors tm WHERE tm.match_id = m.id AND tm.club_id = $1) AS minors_declared,
              (SELECT count(*)::int FROM tagging_pass tp WHERE tp.match_id = m.id AND tp.club_id = $1 AND tp.status = 'open') AS open_passes,
              (SELECT count(*)::int FROM tagging_pass tp WHERE tp.match_id = m.id AND tp.club_id = $1 AND tp.status = 'submitted') AS submitted_passes,
              ((SELECT ms.action FROM match_signoff ms WHERE ms.match_id = m.id AND ms.club_id = $1 ORDER BY ms.id DESC LIMIT 1) = 'sign') AS is_signed
         FROM tg_match m
        WHERE m.club_id = $1
        ORDER BY m.match_date DESC NULLS LAST, m.id DESC`,
      [clubId]
    );

    const progress = matchesRes.rows.map((row) => {
      const blockers: string[] = [];
      if (!row.has_video) blockers.push("missing_video");
      if (!row.has_sync) blockers.push("missing_sync");
      if (!row.has_own_lineup) blockers.push("missing_own_lineup");
      if (!row.has_opp_lineup) blockers.push("missing_opp_lineup");
      if (!row.minors_declared) blockers.push("minors_undeclared");

      return {
        match_id: row.id,
        code: row.code,
        match_date: row.match_date,
        status: row.status,
        pipeline: {
          video: row.has_video,
          sync: row.has_sync,
          lineups: row.has_own_lineup && row.has_opp_lineup,
          minors: row.minors_declared,
        },
        open_passes: row.open_passes,
        submitted_passes: row.submitted_passes,
        is_signed: row.is_signed,
        blockers,
      };
    });

    return progress;
  });
}

/**
 * 13. profile&user=: Tagger profile, events/hour, correction rate
 * Allowed roles: qa_lead, or the tagger themselves
 * Pack Citation: §4.1 table, page 76
 */
export async function getProfile(
  clubId: ClubId,
  targetUserId: number,
  requestingUserId: number,
  requestingUserRole: Role
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const userRes = await c.query(
      `SELECT u.id, u.email, u.role, u.name, u.name_ar,
              tp.bio, tp.languages, tp.calibration, tp.notes
         FROM users u
         LEFT JOIN tagger_profile tp ON tp.user_id = u.id AND tp.club_id = $2
        WHERE u.id = $1`,
      [targetUserId, clubId]
    );

    if (userRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المستخدم غير موجود" };
    }

    const user = userRes.rows[0];

    // Compute basic event count and metrics
    const statsRes = await c.query(
      `SELECT count(*)::int AS total_annotations
         FROM annotation
        WHERE created_by = $1 AND club_id = $2`,
      [targetUserId, clubId]
    );

    return {
      status: 200,
      data: {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          name: user.name,
          name_ar: user.name_ar,
        },
        profile: {
          bio: user.bio,
          languages: user.languages || [],
          calibration: user.calibration || {},
          notes: user.notes,
        },
        stats: {
          total_annotations: statsRes.rows[0]?.total_annotations ?? 0,
          events_per_hour: null,
          correction_rate: null,
          pilot_benchmarks: {
            events_per_hour: 45.0, // Baseline pilot estimate (Pack §4.1)
            correction_rate: 0.04, // Baseline pilot tolerance (Pack §4.1)
          },
        },
      },
    };
  });
}

/**
 * ── Phase 3a: Setup Operations (Pack §4.1 Table, page 76) ──
 * Allowed roles: qa_lead, analyst, admin
 */

async function auditLog(
  c: any,
  userId: number,
  clubId: string,
  action: string,
  entity: string,
  entityId: string | number
) {
  await c.query(
    `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
     VALUES ($1, $2, $3, $4, $5)`,
    [userId, clubId, action, entity, String(entityId)]
  );
}

/**
 * match.save (TG-02): returns 409 duplicate for the same date and teams unless force is sent (store.ts:240)
 */
export async function saveMatch(
  clubId: ClubId,
  userId: number,
  body: {
    match_id?: number;
    code?: string;
    match_date: string;
    home_team_id: number;
    away_team_id: number;
    competition?: string;
    venue?: string;
    round?: string;
    pitch_length_m?: number;
    pitch_width_m?: number;
    force?: boolean;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_date || !body.home_team_id || !body.away_team_id) {
      return { status: 400, error: "invalid_request", error_ar: "تاريخ المباراة والفريقان مطلوبان" };
    }

    // Both teams must exist in this tenant (otherwise the FK would surface as a 500).
    const teamCheck = await c.query(
      "SELECT id FROM tg_team WHERE club_id = $1 AND id = ANY($2::int[])",
      [clubId, [body.home_team_id, body.away_team_id]]
    );
    const foundTeams = new Set(teamCheck.rows.map((r: any) => r.id));
    if (!foundTeams.has(Number(body.home_team_id)) || !foundTeams.has(Number(body.away_team_id))) {
      return { status: 404, error: "not_found", error_ar: "الفريق غير موجود" };
    }

    let matchId = body.match_id;
    if (matchId) {
      const existsCheck = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`, [matchId, clubId]);
      if (existsCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    // 409 duplicate check unless force: true
    if (!body.force) {
      let dupQuery = `
        SELECT id FROM tg_match
         WHERE club_id = $1
           AND match_date = $2
           AND home_team_id = $3
           AND away_team_id = $4
      `;
      const params: any[] = [clubId, body.match_date, body.home_team_id, body.away_team_id];
      if (body.match_id) {
        dupQuery += ` AND id <> $5`;
        params.push(body.match_id);
      }
      const dup = await c.query(dupQuery, params);
      if (dup.rows.length > 0) {
        return {
          status: 409,
          error: "duplicate",
          conflict_match_id: dup.rows[0].id,
          error_ar: "مباراة بنفس التاريخ والفريقين موجودة بالفعل",
        };
      }
    }

    if (matchId) {
      const updRes = await c.query(
        `UPDATE tg_match
            SET match_date = $1, home_team_id = $2, away_team_id = $3,
                competition = COALESCE($4, competition), venue = COALESCE($5, venue),
                round = COALESCE($6, round)
          WHERE id = $7 AND club_id = $8
          RETURNING id`,
        [body.match_date, body.home_team_id, body.away_team_id, body.competition, body.venue, body.round, matchId, clubId]
      );
      if (updRes.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    } else {
      const code = body.code || `MATCH_${Date.now()}`;
      const res = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, home_team_id, away_team_id, competition, venue, round, pitch_length_m, pitch_width_m, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'setup')
         RETURNING id`,
        [clubId, code, body.match_date, body.home_team_id, body.away_team_id, body.competition || "League", body.venue, body.round, body.pitch_length_m, body.pitch_width_m]
      );
      matchId = res.rows[0].id;

      // Lifecycle status row: 'setup' on creation
      await c.query(
        `INSERT INTO tg_match_status (club_id, match_id, status, reason, changed_by)
         VALUES ($1, $2, 'setup', 'Initial match setup', $3)`,
        [clubId, matchId, userId]
      );
    }

    await auditLog(c, userId, clubId, "MATCH_SAVE", "tg_match", matchId!);
    return { status: 200, data: { success: true, id: matchId!, match_id: matchId! } };
  });
}

/**
 * team.add (TG-02): adds a new team
 */
export async function addTeam(
  clubId: ClubId,
  userId: number,
  body: {
    code: string;
    name: string;
    name_ar?: string;
    is_tenant_team?: boolean;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.code || !body.name) {
      return { status: 400, error: "invalid_request", error_ar: "رمز الفريق واسمه مطلوبان" };
    }

    const dup = await c.query(
      `SELECT id FROM tg_team WHERE club_id = $1 AND code = $2`,
      [clubId, body.code]
    );
    if (dup.rows.length > 0) {
      return { status: 409, error: "duplicate", error_ar: "رمز الفريق مكرر بالفعل" };
    }

    const res = await c.query(
      `INSERT INTO tg_team (club_id, code, name, name_ar, is_tenant_team)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [clubId, body.code, body.name, body.name_ar || body.name, body.is_tenant_team || false]
    );
    const teamId = res.rows[0].id;

    await auditLog(c, userId, clubId, "TEAM_ADD", "tg_team", teamId);
    return { status: 200, data: { success: true, id: teamId, team_id: teamId } };
  });
}

/**
 * lineup.save (TG-03): expected_version, 409 on conflict (:284);
 * returns labels_dropped when opponent labels were not stored under the minors rule (:302).
 * Append-only on tg_lineup (only INSERT).
 */
export async function saveLineup(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    side: "own" | "opp";
    expected_version: number;
    players: Array<{
      shirt?: number;
      label: string;
      player_key: string;
      position_code?: string;
      starter?: boolean;
    }>;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || !body.side || body.expected_version === undefined || !Array.isArray(body.players) || body.players.length === 0) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات التشكيلة غير مكتملة" };
    }

    const matchCheck = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`, [body.match_id, clubId]);
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 1. Verify expected_version
    const verRes = await c.query(
      `SELECT COALESCE(max(version), 0) AS current_version
         FROM tg_lineup
        WHERE match_id = $1 AND side = $2 AND club_id = $3`,
      [body.match_id, body.side, clubId]
    );
    const currentVersion = Number(verRes.rows[0].current_version);
    if (currentVersion !== body.expected_version) {
      return {
        status: 409,
        error: "conflict",
        error_ar: "تعارض في إصدار التشكيلة (الإصدار غير متطابق)",
      };
    }

    // 2. Check minors rule (:302)
    // Opponent labels are not stored while opponent's minors status is anything other than 'none'
    // (drop labels for 'present', 'unknown', AND when no declaration exists yet). Own-side unaffected.
    let labels_dropped = false;
    if (body.side === "opp") {
      const minorsCheck = await c.query(
        `SELECT status FROM tg_minors
          WHERE match_id = $1 AND side = 'opp' AND club_id = $2
          ORDER BY id DESC LIMIT 1`,
        [body.match_id, clubId]
      );
      if (minorsCheck.rows.length === 0 || minorsCheck.rows[0].status !== "none") {
        labels_dropped = true;
      }
    }

    const nextVersion = currentVersion + 1;

    // Append-only INSERT into tg_lineup
    for (let idx = 0; idx < body.players.length; idx++) {
      const p = body.players[idx];
      const label = labels_dropped
        ? (p.shirt != null ? `P${p.shirt}` : `P#${idx + 1}`)
        : p.label;
      const playerKey = labels_dropped
        ? `${body.side}-${p.shirt ?? `p${idx + 1}`}`
        : p.player_key;
      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, position_code, starter)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [clubId, body.match_id, body.side, nextVersion, p.shirt ?? null, label, playerKey, p.position_code ?? null, p.starter ?? true]
      );
    }

    await auditLog(c, userId, clubId, "LINEUP_SAVE", "tg_lineup", body.match_id);
    return {
      status: 200,
      data: { success: true, version: nextVersion, labels_dropped },
    };
  });
}

/**
 * minors.set (TG-03): declare minors status for side (append-only on tg_minors)
 */
export async function setMinors(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    side: "own" | "opp";
    status: "none" | "present" | "unknown";
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || !body.side || !["none", "present", "unknown"].includes(body.status)) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات إقرار القاصرين غير صحيحة" };
    }

    const res = await c.query(
      `INSERT INTO tg_minors (club_id, match_id, side, status, declared_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [clubId, body.match_id, body.side, body.status, userId]
    );

    await auditLog(c, userId, clubId, "MINORS_SET", "tg_minors", res.rows[0].id);
    return { status: 200, data: { success: true, id: res.rows[0].id, status: body.status } };
  });
}

/**
 * timeline.add: creates timeline event (append-only)
 */
export async function addTimeline(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    event_code: string;
    period: number;
    period_ms: number;
    data?: any;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || !body.event_code || body.period === undefined || body.period_ms === undefined) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات الجدول الزمني غير كاملة" };
    }

    const res = await c.query(
      `INSERT INTO tg_timeline (club_id, match_id, event_code, period, period_ms, data, withdrawn, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, false, $7)
       RETURNING id`,
      [clubId, body.match_id, body.event_code, body.period, body.period_ms, JSON.stringify(body.data || {}), userId]
    );
    const id = res.rows[0].id;

    await auditLog(c, userId, clubId, "TIMELINE_ADD", "tg_timeline", id);
    return { status: 200, data: { success: true, id, timeline_id: id } };
  });
}

/**
 * timeline.withdraw: withdraw writes a new row; never a delete (append-only contract)
 */
export async function withdrawTimeline(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    timeline_id: number;
    reason?: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || !body.timeline_id) {
      return { status: 400, error: "invalid_request", error_ar: "معرف الحدث والمباراة مطلوبان" };
    }

    const existing = await c.query(
      `SELECT * FROM tg_timeline WHERE id = $1 AND match_id = $2 AND club_id = $3`,
      [body.timeline_id, body.match_id, clubId]
    );
    if (existing.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الحدث غير موجود" };
    }

    const orig = existing.rows[0];
    const withdrawData = {
      withdrawn_id: orig.id,
      reason: body.reason || "withdrawn",
    };

    // Append-only: INSERT a new row marking withdrawal
    const res = await c.query(
      `INSERT INTO tg_timeline (club_id, match_id, event_code, period, period_ms, data, withdrawn, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, true, $7)
       RETURNING id`,
      [clubId, orig.match_id, orig.event_code, orig.period, orig.period_ms, JSON.stringify(withdrawData), userId]
    );

    await auditLog(c, userId, clubId, "TIMELINE_WITHDRAW", "tg_timeline", res.rows[0].id);
    return {
      status: 200,
      data: {
        ok: true,
        success: true,
        withdrawn: true,
        withdrawn_id: orig.id,
        withdrawal_id: res.rows[0].id,
        withdrawal_row_id: res.rows[0].id,
      },
    };
  });
}

/**
 * direction.set (TG-04): sets attack direction for period (append-only on tg_direction)
 */
export async function setDirection(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    period: number;
    attack_dir: "left_to_right" | "right_to_left";
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || !body.period || !["left_to_right", "right_to_left"].includes(body.attack_dir)) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات اتجاه الهجوم غير صالحة" };
    }

    const res = await c.query(
      `INSERT INTO tg_direction (club_id, match_id, period, attack_dir)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [clubId, body.match_id, body.period, body.attack_dir]
    );

    await auditLog(c, userId, clubId, "DIRECTION_SET", "tg_direction", res.rows[0].id);
    return { status: 200, data: { success: true, id: res.rows[0].id, attack_dir: body.attack_dir } };
  });
}

/**
 * sync.save (TG-05): expected_version, 409 on conflict (:398).
 * Anchors: kickoff, period_end, resume. Immutable versions.
 */
export async function saveSync(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    expected_version: number;
    anchors: Array<{
      period: number;
      kind: "kickoff" | "period_end" | "resume";
      video_ms: number;
      period_ms: number;
    }>;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.match_id || body.expected_version === undefined || !Array.isArray(body.anchors)) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات المزامنة غير كاملة" };
    }

    const matchCheck = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`, [body.match_id, clubId]);
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 1. Verify expected_version
    const verRes = await c.query(
      `SELECT COALESCE(max(version), 0) AS current_version
         FROM sync_set
        WHERE match_id = $1 AND club_id = $2`,
      [body.match_id, clubId]
    );
    const currentVersion = Number(verRes.rows[0].current_version);
    if (currentVersion !== body.expected_version) {
      return {
        status: 409,
        error: "conflict",
        error_ar: "تعارض في إصدار المزامنة (الإصدار غير متطابق)",
      };
    }

    const nextVersion = currentVersion + 1;

    // Append-only: create new sync_set version
    const ssRes = await c.query(
      `INSERT INTO sync_set (club_id, match_id, version, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [clubId, body.match_id, nextVersion, userId]
    );
    const syncSetId = ssRes.rows[0].id;

    // Append anchors
    for (const a of body.anchors) {
      await c.query(
        `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [clubId, syncSetId, a.period, a.kind, a.video_ms, a.period_ms]
      );
    }

    await auditLog(c, userId, clubId, "SYNC_SAVE", "sync_set", syncSetId);
    return {
      status: 200,
      data: { success: true, sync_set_id: syncSetId, version: nextVersion },
    };
  });
}

/**
 * ── Phase 3b Pass Flow Operations ────────────────────────────
 */

/**
 * pass.open (TG-01): Opens a tagging pass under the 9-step precondition chain of Pack §2.3.
 * Roles: annotator, qa_lead, analyst
 */
export async function openPass(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    match_id: number;
    purpose?: "primary" | "blind_second" | "trial";
    blind?: boolean;
    tag_template_version_id?: number;
    media_asset_id?: number;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    const purpose = body.purpose || "primary";

    // 1. Role check: annotator, qa_lead, analyst
    if (!["annotator", "qa_lead", "analyst"].includes(userRole)) {
      return { status: 403, error: "forbidden", error_ar: "الدور غير مصرح له بفتح وسم" };
    }

    if (!body.match_id) {
      return { status: 400, error: "invalid_request", error_ar: "معرف المباراة مطلوب" };
    }

    const matchRes = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [body.match_id, clubId]);
    if (matchRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 2. Match not signed (Pack §2.3)
    const signCheck = await c.query(
      "SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [body.match_id, clubId]
    );
    if (signCheck.rows[0]?.action === "sign") {
      return { status: 400, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }

    // 3. Taxonomy frozen unless purpose trial (Pack §2.3)
    if (purpose !== "trial") {
      const taxCheck = await c.query("SELECT status FROM taxonomy_version ORDER BY id DESC LIMIT 1");
      if (taxCheck.rows.length === 0 || taxCheck.rows[0].status !== "frozen") {
        return { status: 400, error: "taxonomy_not_frozen", error_ar: "إصدار التصنيف غير مجمد" };
      }
    }

    // 4. Minors declared for both sides (Pack §2.3)
    const minorsCheck = await c.query(
      "SELECT DISTINCT side FROM tg_minors WHERE match_id = $1 AND club_id = $2",
      [body.match_id, clubId]
    );
    const declaredSides = minorsCheck.rows.map((r: any) => r.side);
    if (!declaredSides.includes("own") || !declaredSides.includes("opp")) {
      return { status: 400, error: "minors_undeclared", error_ar: "إقرار القاصرين مطلوب لكلا الفريقين" };
    }

    // 5. Own lineup saved (Pack §2.3)
    const lineupCheck = await c.query(
      "SELECT 1 FROM tg_lineup WHERE match_id = $1 AND side = 'own' AND club_id = $2 LIMIT 1",
      [body.match_id, clubId]
    );
    if (lineupCheck.rows.length === 0) {
      return { status: 400, error: "lineup_missing", error_ar: "تشكيلة الفريق الخاص مطلوبة قبل فتح الوسم" };
    }

    // 6. Media present, READY (upload_state='completed', hash+probe succeeded), and not an external/local link (Pack §2.3, §4.4)
    const mediaCheck = await c.query(
      `SELECT ma.id, ma.duration_ms
         FROM media_asset ma
        WHERE ma.match_id = $1
          AND ma.club_id = $2
          AND ma.kind IN ('original', 'proxy')
          AND ma.upload_state = 'completed'
          AND ma.sha256 IS NOT NULL
          AND ma.duration_ms IS NOT NULL
          AND EXISTS (
            SELECT 1 FROM media_job mj
             WHERE mj.club_id = $2 AND mj.asset_ref = ma.id::text AND mj.kind = 'hash' AND mj.status = 'succeeded'
               AND (mj.result->>'matches_expected' IS NULL OR mj.result->>'matches_expected' = 'true')
          )
          AND EXISTS (
            SELECT 1 FROM media_job mj
             WHERE mj.club_id = $2 AND mj.asset_ref = ma.id::text AND mj.kind = 'probe' AND mj.status = 'succeeded'
          )
        ORDER BY ma.id ASC
        LIMIT 1`,
      [body.match_id, clubId]
    );
    if (mediaCheck.rows.length === 0) {
      return { status: 400, error: "media_missing", error_ar: "الوسائط غير موجودة أو مجرد رابط خارجي" };
    }
    const mediaAsset = mediaCheck.rows[0];

    // 7. First-half kickoff synced (Pack §2.3)
    const kickoffCheck = await c.query(
      `SELECT sa.id FROM sync_anchor sa
         JOIN sync_set ss ON ss.id = sa.sync_set_id
        WHERE ss.match_id = $1 AND sa.club_id = $2 AND sa.period = 1 AND sa.kind = 'kickoff'
        LIMIT 1`,
      [body.match_id, clubId]
    );
    if (kickoffCheck.rows.length === 0) {
      return { status: 400, error: "kickoff_unsynced", error_ar: "نقطة انطلاق الشوط الأول غير متزامنة" };
    }

    // 8. No other open pass by the same user on the match (Pack §2.3)
    const userOpenPass = await c.query(
      "SELECT 1 FROM tagging_pass WHERE match_id = $1 AND user_id = $2 AND club_id = $3 AND status = 'open'",
      [body.match_id, userId, clubId]
    );
    if (userOpenPass.rows.length > 0) {
      return { status: 400, error: "user_has_open_pass", error_ar: "لديك وسم مفتوح بالفعل لهذه المباراة" };
    }

    // 9. The same user cannot hold both primary and blind_second on one match (Pack §2.3)
    if (purpose === "primary" || purpose === "blind_second") {
      const opposingPurpose = purpose === "primary" ? "blind_second" : "primary";
      const userOpposingPass = await c.query(
        "SELECT 1 FROM tagging_pass WHERE match_id = $1 AND user_id = $2 AND club_id = $3 AND purpose = $4",
        [body.match_id, userId, clubId, opposingPurpose]
      );
      if (userOpposingPass.rows.length > 0) {
        return {
          status: 400,
          error: "cannot_hold_primary_and_blind",
          error_ar: "لا يمكن لنفس المستخدم تولي الوسم الأساسي والأعمى لنفس المباراة",
        };
      }
    }

    const isBlind = purpose === "blind_second" || !!body.blind;

    let pass;
    try {
      const passRes = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, tag_template_version_id, media_asset_id, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'open')
         RETURNING *`,
        [clubId, body.match_id, userId, purpose, isBlind, body.tag_template_version_id || null, body.media_asset_id || mediaAsset.id]
      );
      pass = passRes.rows[0];
    } catch (err: any) {
      if (err.code === "23505") {
        return { status: 400, error: "user_has_open_pass", error_ar: "لديك وسم مفتوح بالفعل لهذه المباراة" };
      }
      throw err;
    }

    // Lifecycle status transition: 'tagging' on open pass (if setup or in_review)
    const statusCheck = await c.query(
      "SELECT status FROM tg_match_status WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [body.match_id, clubId]
    );
    if (statusCheck.rows.length === 0 || statusCheck.rows[0].status === "setup" || statusCheck.rows[0].status === "in_review") {
      await c.query(
        `INSERT INTO tg_match_status (club_id, match_id, status, reason, changed_by)
         VALUES ($1, $2, 'tagging', 'Pass opened', $3)`,
        [clubId, body.match_id, userId]
      );
    }

    await auditLog(c, userId, clubId, "PASS_OPEN", "tagging_pass", pass.id);
    return { status: 200, data: { success: true, pass } };
  });
}

/**
 * annotate (TG-06): Creates a new annotation with initial revision under content validations.
 * Idempotent on client_op_id.
 * Validates: capture after video end, inside exclusion, player not in lineup, player not on pitch.
 * Derives period_ms using derive(video_ms, anchors).
 */
export async function annotate(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    pass_id: number;
    client_op_id: string;
    kind?: "event" | "interval";
    term_code: string;
    side: "own" | "opp";
    video_ms: number;
    video_end_ms?: number;
    player_key?: string;
    shirt?: number;
    qualifiers?: Record<string, any>;
    participants?: Record<string, any>;
    links?: any[];
    context?: Record<string, any>;
    location_state?: string;
    x?: number;
    y?: number;
    end_x?: number;
    end_y?: number;
    note?: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.pass_id || !body.client_op_id || !body.term_code || !body.side || body.video_ms === undefined) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات الحدث غير كاملة" };
    }

    // 1. Fetch pass and verify owner + open status BEFORE client_op_id replay lookup
    const passRes = await c.query("SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2", [body.pass_id, clubId]);
    if (passRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    }
    const pass = passRes.rows[0];

    if (pass.user_id !== userId) {
      return { status: 403, error: "forbidden", error_ar: "الوسم متاح لمالكه فقط" };
    }

    // 2. Idempotency on client_op_id (scoped to club; collision with another pass is 409 conflict)
    const existing = await c.query(
      `SELECT a.id, a.client_op_id, a.match_id, a.pass_id, ar.id AS revision_id, ar.rev, ar.term_code, ar.video_ms, ar.period_ms, ar.state
         FROM annotation a
         LEFT JOIN annotation_revision ar ON ar.annotation_id = a.id
        WHERE a.client_op_id = $1 AND a.club_id = $2
        ORDER BY ar.rev DESC NULLS LAST LIMIT 1`,
      [body.client_op_id, clubId]
    );
    if (existing.rows.length > 0) {
      if (Number(existing.rows[0].pass_id) !== Number(pass.id)) {
        return {
          status: 409,
          error: "client_op_id_conflict",
          error_ar: "معرف العملية مستخدم في وسم آخر",
        };
      }
      return {
        status: 200,
        data: {
          success: true,
          idempotent: true,
          annotation_id: existing.rows[0].id,
          revision_id: existing.rows[0].revision_id,
          period_ms: existing.rows[0].period_ms !== null ? Number(existing.rows[0].period_ms) : null,
        },
      };
    }

    // 3. Match not signed (checked before pass status: a signed match blocks annotation regardless)
    const signCheck = await c.query(
      "SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [pass.match_id, clubId]
    );
    if (signCheck.rows[0]?.action === "sign") {
      return { status: 400, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }

    if (pass.status !== "open") {
      return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق أو تم تسليمه" };
    }

    // 4. checkContent validations:
    // a. Capture time after end of video (use pass's own media_asset_id when set)
    const mediaRes = pass.media_asset_id
      ? await c.query(
          "SELECT duration_ms FROM media_asset WHERE id = $1 AND club_id = $2",
          [pass.media_asset_id, clubId]
        )
      : await c.query(
          "SELECT duration_ms FROM media_asset WHERE match_id = $1 AND club_id = $2 AND kind IN ('original', 'proxy') ORDER BY id ASC LIMIT 1",
          [pass.match_id, clubId]
        );
    if (mediaRes.rows.length > 0 && mediaRes.rows[0].duration_ms) {
      if (body.video_ms > Number(mediaRes.rows[0].duration_ms)) {
        return { status: 400, error: "capture_after_video_end", error_ar: "وقت الالتقاط بعد نهاية الفيديو" };
      }
    }

    // b. Inside a replay/exclusion via media_exclusion
    // Resolve latest sync_set for this match (#68)
    const latestSyncRes = await c.query(
      `SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1`,
      [pass.match_id, clubId]
    );
    const latestSyncId = latestSyncRes.rows[0]?.id ?? null;

    // b. Inside exclusion (latest sync_set only)
    if (latestSyncId) {
      const exclCheck = await c.query(
        `SELECT 1 FROM media_exclusion
          WHERE sync_set_id = $1 AND club_id = $2 AND $3 >= start_video_ms AND $3 <= end_video_ms`,
        [latestSyncId, clubId, body.video_ms]
      );
      if (exclCheck.rows.length > 0) {
        return { status: 400, error: "inside_exclusion", error_ar: "وقت الالتقاط يقع ضمن استبعاد أو إعادة عرض" };
      }
    }

    // Fetch anchors for the latest sync_set (needed for period_ms & timeline comparison)
    const anchorsRes = latestSyncId
      ? await c.query(
          `SELECT period, kind, video_ms, period_ms
             FROM sync_anchor
            WHERE sync_set_id = $1 AND club_id = $2
            ORDER BY period, video_ms ASC`,
          [latestSyncId, clubId]
        )
      : { rows: [] };
    const anchors = anchorsRes.rows;
    const derivedPeriodMs = derive(body.video_ms, anchors);

    let activePeriod = 1;
    const latestAnchor = [...anchors].reverse().find((a) => Number(a.video_ms) <= body.video_ms);
    if (latestAnchor) activePeriod = Number(latestAnchor.period);

    // c. Player not in the latest lineup version (#64)
    const playerKey = body.player_key || (body.participants?.actor ? String(body.participants.actor) : undefined);
    const shirt = body.shirt;

    if (playerKey || shirt !== undefined) {
      let lineupQuery = `SELECT * FROM tg_lineup
                          WHERE match_id = $1 AND side = $2 AND club_id = $3
                            AND version = (SELECT COALESCE(MAX(version), 0) FROM tg_lineup WHERE match_id = $1 AND side = $2 AND club_id = $3)`;
      const lineupParams: any[] = [pass.match_id, body.side, clubId];
      if (playerKey && shirt !== undefined) {
        lineupQuery += " AND (player_key = $4 OR shirt = $5)";
        lineupParams.push(playerKey, shirt);
      } else if (playerKey) {
        lineupQuery += " AND player_key = $4";
        lineupParams.push(playerKey);
      } else {
        lineupQuery += " AND shirt = $4";
        lineupParams.push(shirt);
      }
      const playerLineup = await c.query(lineupQuery, lineupParams);
      if (playerLineup.rows.length === 0) {
        return { status: 400, error: "player_not_in_lineup", error_ar: "اللاعب غير مسجل في تشكيلة الفريق" };
      }

      // d. Player not on the pitch at that moment (#75: do not treat missing data.video_ms as 0)
      const pRow = playerLineup.rows[0];
      const isStarter = pRow.starter === true;

      const timelineEvents = await c.query(
        `SELECT * FROM tg_timeline
          WHERE match_id = $1 AND club_id = $2
            AND withdrawn = false
            AND id NOT IN (
              SELECT COALESCE((data->>'withdrawn_id')::bigint, 0)
                FROM tg_timeline
               WHERE match_id = $1 AND club_id = $2 AND withdrawn = true
            )
            AND (
              (data->>'video_ms' IS NOT NULL AND (data->>'video_ms')::bigint <= $3)
              OR (
                data->>'video_ms' IS NULL
                AND $5::bigint IS NOT NULL
                AND (period < $4 OR (period = $4 AND period_ms <= $5))
              )
            )
          ORDER BY period ASC, period_ms ASC, id ASC`,
        [pass.match_id, clubId, body.video_ms, activePeriod, derivedPeriodMs]
      );

      let onPitch = isStarter;
      for (const ev of timelineEvents.rows) {
        const evData = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data || {};
        if (ev.event_code === "substitution") {
          const offKey = String(evData.player_off || evData.off || "");
          const onKey = String(evData.player_on || evData.on || "");
          if (offKey === pRow.player_key || offKey === String(pRow.shirt)) {
            onPitch = false;
          }
          if (onKey === pRow.player_key || onKey === String(pRow.shirt)) {
            onPitch = true;
          }
        } else if (ev.event_code === "red_card" || ev.event_code === "second_yellow") {
          const carded = String(evData.player || evData.player_key || evData.shirt || "");
          if (carded === pRow.player_key || carded === String(pRow.shirt)) {
            onPitch = false;
          }
        }
      }

      if (!onPitch) {
        return { status: 400, error: "player_not_on_pitch", error_ar: "اللاعب ليس في الملعب في هذه اللحظة" };
      }
    }

    // e. Required fields from taxonomy-fields.json
    const taxData = getTaxonomyData();
    const termSpec = taxData.terms?.[body.term_code];
    if (!termSpec) {
      return {
        status: 400,
        error: "invalid_term_code",
        error_ar: `المصطلح '${body.term_code}' غير معرف`,
      };
    }
    if (Array.isArray(termSpec.required)) {
      const q = body.qualifiers || {};
      const p = body.participants || {};
      for (const reqField of termSpec.required) {
        let val: unknown;
        if (reqField.startsWith("participant:")) {
          const roleName = reqField.slice("participant:".length);
          val = p[roleName] !== undefined ? p[roleName] : p[reqField];
        } else {
          val = q[reqField] !== undefined ? q[reqField] : (p[reqField] !== undefined ? p[reqField] : (body as any)[reqField]);
        }
        if (val === undefined || val === null || val === "") {
          return {
            status: 400,
            error: "missing_required_field",
            error_ar: `الحقل المطلوب '${reqField}' مفقود للمصطلح '${body.term_code}'`,
          };
        }
      }
    }

    // Validate qualifier values against allowed_values and value_sets (#63)
    const allowedMap = termSpec.allowed_values || {};
    const valueSets = taxData.value_sets || {};
    const qInput = body.qualifiers || {};
    for (const [fieldName, val] of Object.entries(qInput)) {
      if (val === undefined || val === null) continue;
      const allowedList =
        allowedMap[fieldName] ??
        valueSets[`${body.term_code}.${fieldName}`] ??
        valueSets[fieldName];
      if (Array.isArray(allowedList) && !allowedList.includes(val)) {
        return {
          status: 400,
          error: "invalid_field_value",
          error_ar: `قيمة غير صالحة '${val}' للحقل '${fieldName}'`,
        };
      }
    }

    // Apply pass defaults and derive receiver (#67)
    const qualifiersOut: Record<string, any> = { ...(body.qualifiers || {}) };
    const participantsOut: Record<string, any> = { ...(body.participants || {}) };
    if (body.term_code === "pass") {
      if (qualifiersOut.height === undefined) qualifiersOut.height = "ground";
      if (qualifiersOut.restart === undefined) qualifiersOut.restart = "none";
      if (qualifiersOut.outcome === "completed") {
        if (participantsOut.intended_recipient !== undefined && participantsOut.receiver === undefined) {
          participantsOut.receiver = participantsOut.intended_recipient;
        }
      } else {
        delete participantsOut.receiver;
      }
    }

    const kind = body.kind || (termSpec?.kind === "interval" ? "interval" : "event");

    // Append-only INSERT into annotation (handles simultaneous concurrency on client_op_id per club)
    const annRes = await c.query(
      `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
       VALUES ($1, $2, $3, 'human', $4, $5, $6)
       ON CONFLICT (club_id, client_op_id) DO NOTHING
       RETURNING id`,
      [clubId, pass.match_id, kind, pass.id, userId, body.client_op_id]
    );

    let annId: number;
    if (annRes.rows.length === 0) {
      const ex = await c.query(
        `SELECT a.id, a.client_op_id, a.match_id, a.pass_id, ar.id AS revision_id, ar.rev, ar.term_code, ar.video_ms, ar.period_ms, ar.state
           FROM annotation a
           LEFT JOIN annotation_revision ar ON ar.annotation_id = a.id
          WHERE a.client_op_id = $1 AND a.club_id = $2
          ORDER BY ar.rev DESC NULLS LAST LIMIT 1`,
        [body.client_op_id, clubId]
      );
      if (ex.rows.length > 0) {
        if (Number(ex.rows[0].pass_id) !== Number(pass.id)) {
          return {
            status: 409,
            error: "client_op_id_conflict",
            error_ar: "معرف العملية مستخدم في وسم آخر",
          };
        }
        return {
          status: 200,
          data: {
            success: true,
            idempotent: true,
            annotation_id: ex.rows[0].id,
            revision_id: ex.rows[0].revision_id,
            period_ms: ex.rows[0].period_ms !== null ? Number(ex.rows[0].period_ms) : null,
          },
        };
      }
      return { status: 500, error: "concurrent_insert_failed", error_ar: "فشل الإدراج المتزامن" };
    }
    annId = annRes.rows[0].id;

    // D-32: If coordinates were submitted in diagram frame, recompute canonical coords from tg_direction
    let canonX = body.x ?? null;
    let canonY = body.y ?? null;
    let canonEndX = body.end_x ?? null;
    let canonEndY = body.end_y ?? null;
    const contextOut: Record<string, any> = { ...(body.context || {}) };
    if (contextOut.entry_frame === "diagram" && (canonX !== null || canonEndX !== null)) {
      const dirRes = await c.query(
        `SELECT attack_dir FROM tg_direction
          WHERE club_id = $1 AND match_id = $2 AND period = $3
          ORDER BY id DESC LIMIT 1`,
        [clubId, pass.match_id, activePeriod]
      );
      const attackDir: AttackDirection =
        dirRes.rows[0]?.attack_dir === "right_to_left" ? "right_to_left" : "left_to_right";
      if (canonX !== null && canonY !== null) {
        const pt = toCanon(Number(canonX), Number(canonY), attackDir, body.side);
        canonX = pt.x;
        canonY = pt.y;
      }
      if (canonEndX !== null && canonEndY !== null) {
        const endPt = toCanon(Number(canonEndX), Number(canonEndY), attackDir, body.side);
        canonEndX = endPt.x;
        canonEndY = endPt.y;
      }
      contextOut.coords_version = COORDS_VERSION;
      contextOut.attack_dir = attackDir;
    }

    // Append-only INSERT into annotation_revision
    const revRes = await c.query(
      `INSERT INTO annotation_revision (
         annotation_id, rev, state, video_ms, video_end_ms, period, period_ms,
         term_code, side, qualifiers, participants, links, context,
         location_state, x, y, end_x, end_y, note, created_by
       ) VALUES ($1, 1, 'active', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING id`,
      [
        annId,
        body.video_ms,
        body.video_end_ms || null,
        activePeriod,
        derivedPeriodMs,
        body.term_code,
        body.side,
        JSON.stringify(qualifiersOut),
        JSON.stringify(participantsOut),
        JSON.stringify(body.links || []),
        JSON.stringify(contextOut),
        body.location_state || "entered",
        canonX,
        canonY,
        canonEndX,
        canonEndY,
        body.note || null,
        userId,
      ]
    );
    const revId = revRes.rows[0].id;

    await auditLog(c, userId, clubId, "ANNOTATE", "annotation", annId);
    return {
      status: 200,
      data: {
        success: true,
        annotation_id: annId,
        revision_id: revId,
        period_ms: derivedPeriodMs,
        period: activePeriod,
      },
    };
  });
}

export interface BatchAnnotateItem {
  client_op_id: string;
  kind?: "event" | "interval";
  term_code: string;
  side: "own" | "opp";
  video_ms: number;
  video_end_ms?: number;
  player_key?: string;
  shirt?: number;
  qualifiers?: Record<string, any>;
  participants?: Record<string, any>;
  links?: any[];
  context?: Record<string, any>;
  location_state?: string;
  x?: number;
  y?: number;
  end_x?: number;
  end_y?: number;
  note?: string;
}

const MAX_BATCH_EVENTS = 2000;

/**
 * annotate.batch (TG-06): High-throughput atomic batch ingestion.
 * Validates pass preconditions, latest tg_lineup, latest sync_set, exclusions,
 * timeline, and tg_direction ONCE per batch inside withTenant(), then validates
 * every event against all annotate() rules before bulk-inserting annotations and
 * rev 1 revisions in a single transaction.
 */
export async function annotateBatch(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    pass_id: number;
    events: BatchAnnotateItem[];
  }
): Promise<StoreResult> {
  if (!body.pass_id || !Array.isArray(body.events) || body.events.length === 0) {
    return { status: 400, error: "invalid_request", error_ar: "معرف الوسم وقائمة الأحداث مطلوبان" };
  }
  if (body.events.length > MAX_BATCH_EVENTS) {
    return {
      status: 400,
      error: "batch_too_large",
      error_ar: `الحد الأقصى للدفعة هو ${MAX_BATCH_EVENTS} حدث`,
    };
  }

  return withTenant(pool, clubId, async (c) => {
    // 1. Fetch pass and verify owner
    const passRes = await c.query(
      "SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2",
      [body.pass_id, clubId]
    );
    if (passRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    }
    const pass = passRes.rows[0];
    if (pass.user_id !== userId) {
      return { status: 403, error: "forbidden", error_ar: "الوسم متاح لمالكه فقط" };
    }

    // 2. Match not signed (checked before pass status, identical to annotate)
    const signCheck = await c.query(
      "SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [pass.match_id, clubId]
    );
    if (signCheck.rows[0]?.action === "sign") {
      return { status: 400, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }

    if (pass.status !== "open") {
      return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق أو تم تسليمه" };
    }

    // 3. Pre-fetch match-level context ONCE per batch
    const mediaRes = pass.media_asset_id
      ? await c.query(
          "SELECT duration_ms FROM media_asset WHERE id = $1 AND club_id = $2",
          [pass.media_asset_id, clubId]
        )
      : await c.query(
          "SELECT duration_ms FROM media_asset WHERE match_id = $1 AND club_id = $2 AND kind IN ('original', 'proxy') ORDER BY id ASC LIMIT 1",
          [pass.match_id, clubId]
        );
    const mediaDurationMs =
      mediaRes.rows.length > 0 && mediaRes.rows[0].duration_ms
        ? Number(mediaRes.rows[0].duration_ms)
        : null;

    const latestSyncRes = await c.query(
      "SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1",
      [pass.match_id, clubId]
    );
    const latestSyncId = latestSyncRes.rows[0]?.id ?? null;

    const exclRes = latestSyncId
      ? await c.query(
          `SELECT start_video_ms, end_video_ms FROM media_exclusion
            WHERE sync_set_id = $1 AND club_id = $2`,
          [latestSyncId, clubId]
        )
      : { rows: [] as any[] };
    const anchorsRes = latestSyncId
      ? await c.query(
          `SELECT period, kind, video_ms, period_ms
             FROM sync_anchor
            WHERE sync_set_id = $1 AND club_id = $2
            ORDER BY period, video_ms ASC`,
          [latestSyncId, clubId]
        )
      : { rows: [] as any[] };
    const lineupRes = await c.query(
      `SELECT l.*
         FROM tg_lineup l
         JOIN (
           SELECT side, MAX(version) AS max_ver
             FROM tg_lineup
            WHERE match_id = $1 AND club_id = $2
            GROUP BY side
         ) lv ON lv.side = l.side AND lv.max_ver = l.version
        WHERE l.match_id = $1 AND l.club_id = $2`,
      [pass.match_id, clubId]
    );
    const timelineRes = await c.query(
      `SELECT * FROM tg_timeline
        WHERE match_id = $1 AND club_id = $2
          AND withdrawn = false
          AND id NOT IN (
            SELECT COALESCE((data->>'withdrawn_id')::bigint, 0)
              FROM tg_timeline
             WHERE match_id = $1 AND club_id = $2 AND withdrawn = true
          )
        ORDER BY period ASC, period_ms ASC, id ASC`,
      [pass.match_id, clubId]
    );
    const dirRes = await c.query(
      `SELECT DISTINCT ON (period) period, attack_dir
         FROM tg_direction
        WHERE club_id = $1 AND match_id = $2
        ORDER BY period, id DESC`,
      [clubId, pass.match_id]
    );

    const exclusions = exclRes.rows.map((r) => ({
      start: Number(r.start_video_ms),
      end: Number(r.end_video_ms),
    }));
    const anchors = anchorsRes.rows;

    const lineupBySide: Record<string, { byKey: Map<string, any>; byShirt: Map<number, any> }> = {
      own: { byKey: new Map(), byShirt: new Map() },
      opp: { byKey: new Map(), byShirt: new Map() },
    };
    for (const row of lineupRes.rows) {
      const sideBucket = lineupBySide[row.side];
      if (!sideBucket) continue;
      if (row.player_key) sideBucket.byKey.set(String(row.player_key), row);
      if (row.shirt !== null && row.shirt !== undefined) sideBucket.byShirt.set(Number(row.shirt), row);
    }

    const timelineEvents = timelineRes.rows.map((ev) => ({
      ...ev,
      _data: typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data || {},
    }));

    const dirByPeriod = new Map<number, AttackDirection>();
    for (const d of dirRes.rows) {
      dirByPeriod.set(
        Number(d.period),
        d.attack_dir === "right_to_left" ? "right_to_left" : "left_to_right"
      );
    }

    // 4. Pre-fetch existing client_op_ids in this club for idempotency / conflict checks
    const allOpIds = body.events.map((e) => e?.client_op_id).filter(Boolean);
    const existingByOpId = new Map<string, any>();
    if (allOpIds.length > 0) {
      const exRes = await c.query(
        `SELECT DISTINCT ON (a.client_op_id)
                a.id, a.client_op_id, a.pass_id, ar.id AS revision_id, ar.period_ms, ar.period
           FROM annotation a
           LEFT JOIN annotation_revision ar ON ar.annotation_id = a.id
          WHERE a.club_id = $1 AND a.client_op_id = ANY($2::text[])
          ORDER BY a.client_op_id, ar.rev DESC NULLS LAST`,
        [clubId, allOpIds]
      );
      for (const row of exRes.rows) {
        existingByOpId.set(String(row.client_op_id), row);
      }
    }

    const taxData = getTaxonomyData();
    const valueSets = taxData.value_sets || {};

    // 5. Validate ALL events before inserting anything (atomic batch)
    type PreparedEvent = {
      index: number;
      idempotent?: { annotation_id: number; revision_id: number; period_ms: number | null; period: number | null };
      client_op_id: string;
      kind: string;
      term_code: string;
      side: "own" | "opp";
      video_ms: number;
      video_end_ms: number | null;
      activePeriod: number;
      derivedPeriodMs: number | null;
      qualifiersOut: Record<string, any>;
      participantsOut: Record<string, any>;
      links: any[];
      contextOut: Record<string, any>;
      location_state: string;
      canonX: number | null;
      canonY: number | null;
      canonEndX: number | null;
      canonEndY: number | null;
      note: string | null;
    };

    const prepared: PreparedEvent[] = [];
    const seenInBatch = new Map<string, number>();

    for (let i = 0; i < body.events.length; i++) {
      const ev = body.events[i];
      if (!ev || !ev.client_op_id || !ev.term_code || !ev.side || ev.video_ms === undefined) {
        return {
          status: 400,
          error: "invalid_request",
          error_ar: `بيانات الحدث رقم ${i} غير كاملة`,
        };
      }

      // Idempotency against DB
      const existing = existingByOpId.get(ev.client_op_id);
      if (existing) {
        if (Number(existing.pass_id) !== Number(pass.id)) {
          return {
            status: 409,
            error: "client_op_id_conflict",
            error_ar: "معرف العملية مستخدم في وسم آخر",
          };
        }
        prepared.push({
          index: i,
          idempotent: {
            annotation_id: Number(existing.id),
            revision_id: Number(existing.revision_id),
            period_ms: existing.period_ms !== null ? Number(existing.period_ms) : null,
            period: existing.period !== null ? Number(existing.period) : null,
          },
          client_op_id: ev.client_op_id,
          kind: "event",
          term_code: ev.term_code,
          side: ev.side,
          video_ms: ev.video_ms,
          video_end_ms: null,
          activePeriod: 1,
          derivedPeriodMs: null,
          qualifiersOut: {},
          participantsOut: {},
          links: [],
          contextOut: {},
          location_state: "entered",
          canonX: null,
          canonY: null,
          canonEndX: null,
          canonEndY: null,
          note: null,
        });
        continue;
      }

      // Deduplicate repeated client_op_id inside the same batch
      if (seenInBatch.has(ev.client_op_id)) {
        continue;
      }

      // a. Video duration check
      if (mediaDurationMs !== null && ev.video_ms > mediaDurationMs) {
        return {
          status: 400,
          error: "capture_after_video_end",
          error_ar: "وقت الالتقاط بعد نهاية الفيديو",
        };
      }

      // b. Exclusion check
      for (const ex of exclusions) {
        if (ev.video_ms >= ex.start && ev.video_ms <= ex.end) {
          return {
            status: 400,
            error: "inside_exclusion",
            error_ar: "وقت الالتقاط يقع ضمن استبعاد أو إعادة عرض",
          };
        }
      }

      // Derive period & period_ms
      const derivedPeriodMs = derive(ev.video_ms, anchors);
      let activePeriod = 1;
      const latestAnchor = [...anchors].reverse().find((a) => Number(a.video_ms) <= ev.video_ms);
      if (latestAnchor) activePeriod = Number(latestAnchor.period);

      // c & d. Player in lineup + on pitch at moment
      const playerKey = ev.player_key || (ev.participants?.actor ? String(ev.participants.actor) : undefined);
      const shirt = ev.shirt;
      if (playerKey || shirt !== undefined) {
        const sideBucket = lineupBySide[ev.side];
        const pRow =
          (playerKey ? sideBucket?.byKey.get(playerKey) : undefined) ||
          (shirt !== undefined ? sideBucket?.byShirt.get(Number(shirt)) : undefined);
        if (!pRow) {
          return {
            status: 400,
            error: "player_not_in_lineup",
            error_ar: "اللاعب غير مسجل في تشكيلة الفريق",
          };
        }

        let onPitch = pRow.starter === true;
        for (const tev of timelineEvents) {
          const evData = tev._data;
          const hasVideoMs = evData.video_ms !== undefined && evData.video_ms !== null;
          const applies = hasVideoMs
            ? Number(evData.video_ms) <= ev.video_ms
            : derivedPeriodMs !== null &&
              (Number(tev.period) < activePeriod ||
                (Number(tev.period) === activePeriod && Number(tev.period_ms) <= derivedPeriodMs));
          if (!applies) continue;

          if (tev.event_code === "substitution") {
            const offKey = String(evData.player_off || evData.off || "");
            const onKey = String(evData.player_on || evData.on || "");
            if (offKey === pRow.player_key || offKey === String(pRow.shirt)) onPitch = false;
            if (onKey === pRow.player_key || onKey === String(pRow.shirt)) onPitch = true;
          } else if (tev.event_code === "red_card" || tev.event_code === "second_yellow") {
            const carded = String(evData.player || evData.player_key || evData.shirt || "");
            if (carded === pRow.player_key || carded === String(pRow.shirt)) onPitch = false;
          }
        }
        if (!onPitch) {
          return {
            status: 400,
            error: "player_not_on_pitch",
            error_ar: "اللاعب ليس في الملعب في هذه اللحظة",
          };
        }
      }

      // e. Taxonomy term, required fields, value_sets
      const termSpec = taxData.terms?.[ev.term_code];
      if (!termSpec) {
        return {
          status: 400,
          error: "invalid_term_code",
          error_ar: `المصطلح '${ev.term_code}' غير معرف`,
        };
      }
      if (Array.isArray(termSpec.required)) {
        const q = ev.qualifiers || {};
        const p = ev.participants || {};
        for (const reqField of termSpec.required) {
          let val: unknown;
          if (reqField.startsWith("participant:")) {
            const roleName = reqField.slice("participant:".length);
            val = p[roleName] !== undefined ? p[roleName] : p[reqField];
          } else {
            val =
              q[reqField] !== undefined
                ? q[reqField]
                : p[reqField] !== undefined
                ? p[reqField]
                : (ev as any)[reqField];
          }
          if (val === undefined || val === null || val === "") {
            return {
              status: 400,
              error: "missing_required_field",
              error_ar: `الحقل المطلوب '${reqField}' مفقود للمصطلح '${ev.term_code}'`,
            };
          }
        }
      }

      const allowedMap = termSpec.allowed_values || {};
      const qInput = ev.qualifiers || {};
      for (const [fieldName, val] of Object.entries(qInput)) {
        if (val === undefined || val === null) continue;
        const allowedList =
          allowedMap[fieldName] ??
          valueSets[`${ev.term_code}.${fieldName}`] ??
          valueSets[fieldName];
        if (Array.isArray(allowedList) && !allowedList.includes(val)) {
          return {
            status: 400,
            error: "invalid_field_value",
            error_ar: `قيمة غير صالحة '${val}' للحقل '${fieldName}'`,
          };
        }
      }

      // Pass defaults & receiver derivation
      const qualifiersOut: Record<string, any> = { ...(ev.qualifiers || {}) };
      const participantsOut: Record<string, any> = { ...(ev.participants || {}) };
      if (ev.term_code === "pass") {
        if (qualifiersOut.height === undefined) qualifiersOut.height = "ground";
        if (qualifiersOut.restart === undefined) qualifiersOut.restart = "none";
        if (qualifiersOut.outcome === "completed") {
          if (participantsOut.intended_recipient !== undefined && participantsOut.receiver === undefined) {
            participantsOut.receiver = participantsOut.intended_recipient;
          }
        } else {
          delete participantsOut.receiver;
        }
      }

      const kind = ev.kind || (termSpec?.kind === "interval" ? "interval" : "event");

      // D-32 canonical coordinate recomputation
      let canonX = ev.x ?? null;
      let canonY = ev.y ?? null;
      let canonEndX = ev.end_x ?? null;
      let canonEndY = ev.end_y ?? null;
      const contextOut: Record<string, any> = { ...(ev.context || {}) };
      if (contextOut.entry_frame === "diagram" && (canonX !== null || canonEndX !== null)) {
        const attackDir: AttackDirection = dirByPeriod.get(activePeriod) ?? "left_to_right";
        if (canonX !== null && canonY !== null) {
          const pt = toCanon(Number(canonX), Number(canonY), attackDir, ev.side);
          canonX = pt.x;
          canonY = pt.y;
        }
        if (canonEndX !== null && canonEndY !== null) {
          const endPt = toCanon(Number(canonEndX), Number(canonEndY), attackDir, ev.side);
          canonEndX = endPt.x;
          canonEndY = endPt.y;
        }
        contextOut.coords_version = COORDS_VERSION;
        contextOut.attack_dir = attackDir;
      }

      seenInBatch.set(ev.client_op_id, prepared.length);
      prepared.push({
        index: i,
        client_op_id: ev.client_op_id,
        kind,
        term_code: ev.term_code,
        side: ev.side,
        video_ms: ev.video_ms,
        video_end_ms: ev.video_end_ms || null,
        activePeriod,
        derivedPeriodMs,
        qualifiersOut,
        participantsOut,
        links: ev.links || [],
        contextOut,
        location_state: ev.location_state || "entered",
        canonX,
        canonY,
        canonEndX,
        canonEndY,
        note: ev.note || null,
      });
    }

    // 6. Bulk-insert new annotations & rev 1 revisions in a single transaction
    const toInsert = prepared.filter((p) => !p.idempotent);
    const insertedMap = new Map<string, { annotation_id: number; revision_id: number; period_ms: number | null; period: number }>();

    if (toInsert.length > 0) {
      const annRes = await c.query(
        `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
         SELECT $1, $2, u.kind, 'human', $3, $4, u.client_op_id
           FROM UNNEST($5::text[], $6::text[]) AS u(kind, client_op_id)
         ON CONFLICT (club_id, client_op_id) DO NOTHING
         RETURNING id, client_op_id`,
        [
          clubId,
          pass.match_id,
          pass.id,
          userId,
          toInsert.map((p) => p.kind),
          toInsert.map((p) => p.client_op_id),
        ]
      );

      const annIdByOpId = new Map<string, number>();
      for (const row of annRes.rows) {
        annIdByOpId.set(String(row.client_op_id), Number(row.id));
      }

      const newlyInserted = toInsert.filter((p) => annIdByOpId.has(p.client_op_id));
      if (newlyInserted.length > 0) {
        const revRes = await c.query(
          `INSERT INTO annotation_revision (
             annotation_id, rev, state, video_ms, video_end_ms, period, period_ms,
             term_code, side, qualifiers, participants, links, context,
             location_state, x, y, end_x, end_y, note, created_by
           )
           SELECT u.ann_id, 1, 'active', u.video_ms, u.video_end_ms, u.period, u.period_ms,
                  u.term_code, u.side, u.qualifiers, u.participants, u.links, u.context,
                  u.location_state, u.x, u.y, u.end_x, u.end_y, u.note, $1
             FROM UNNEST(
               $2::bigint[],
               $3::bigint[],
               $4::bigint[],
               $5::int[],
               $6::bigint[],
               $7::text[],
               $8::text[],
               $9::jsonb[],
               $10::jsonb[],
               $11::jsonb[],
               $12::jsonb[],
               $13::text[],
               $14::double precision[],
               $15::double precision[],
               $16::double precision[],
               $17::double precision[],
               $18::text[]
             ) AS u(
               ann_id, video_ms, video_end_ms, period, period_ms,
               term_code, side, qualifiers, participants, links, context,
               location_state, x, y, end_x, end_y, note
             )
           RETURNING id, annotation_id`,
          [
            userId,
            newlyInserted.map((p) => annIdByOpId.get(p.client_op_id)!),
            newlyInserted.map((p) => p.video_ms),
            newlyInserted.map((p) => p.video_end_ms),
            newlyInserted.map((p) => p.activePeriod),
            newlyInserted.map((p) => p.derivedPeriodMs),
            newlyInserted.map((p) => p.term_code),
            newlyInserted.map((p) => p.side),
            newlyInserted.map((p) => JSON.stringify(p.qualifiersOut)),
            newlyInserted.map((p) => JSON.stringify(p.participantsOut)),
            newlyInserted.map((p) => JSON.stringify(p.links)),
            newlyInserted.map((p) => JSON.stringify(p.contextOut)),
            newlyInserted.map((p) => p.location_state),
            newlyInserted.map((p) => p.canonX),
            newlyInserted.map((p) => p.canonY),
            newlyInserted.map((p) => p.canonEndX),
            newlyInserted.map((p) => p.canonEndY),
            newlyInserted.map((p) => p.note),
          ]
        );

        const revIdByAnnId = new Map<number, number>();
        for (const r of revRes.rows) {
          revIdByAnnId.set(Number(r.annotation_id), Number(r.id));
        }
        for (const p of newlyInserted) {
          const annId = annIdByOpId.get(p.client_op_id)!;
          insertedMap.set(p.client_op_id, {
            annotation_id: annId,
            revision_id: revIdByAnnId.get(annId)!,
            period_ms: p.derivedPeriodMs,
            period: p.activePeriod,
          });
        }

        await auditLog(c, userId, clubId, "ANNOTATE_BATCH", "tagging_pass", pass.id);
      }
    }

    // Assemble ordered results
    const results = prepared.map((p) => {
      if (p.idempotent) {
        return {
          client_op_id: p.client_op_id,
          idempotent: true,
          ...p.idempotent,
        };
      }
      const ins = insertedMap.get(p.client_op_id);
      return {
        client_op_id: p.client_op_id,
        idempotent: false,
        annotation_id: ins?.annotation_id ?? null,
        revision_id: ins?.revision_id ?? null,
        period_ms: ins?.period_ms ?? null,
        period: ins?.period ?? null,
      };
    });

    return {
      status: 200,
      data: {
        success: true,
        inserted: insertedMap.size,
        idempotent_count: results.filter((r) => r.idempotent).length,
        results,
      },
    };
  });
}

/**
 * revise (TG-06): Creates a new revision for an existing annotation.
 * Checks expected_rev (409 on mismatch), enforces immutable term_code, requires reason.
 * If withdraw=true, writes revision with state 'withdrawn' (append-only contract).
 */
export async function reviseAnnotation(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    annotation_id: number;
    expected_rev: number;
    reason: string;
    withdraw?: boolean;
    term_code?: string;
    video_ms?: number;
    video_end_ms?: number;
    qualifiers?: Record<string, any>;
    participants?: Record<string, any>;
    note?: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.annotation_id || body.expected_rev === undefined || !body.reason) {
      return { status: 400, error: "invalid_request", error_ar: "معرف الحدث ورقم المراجعة المتوقع والسبب مطلوبان" };
    }

    // Lock annotation row to serialize concurrent revisions
    const annRes = await c.query(
      `SELECT a.*, tp.user_id AS pass_owner_id, tp.status AS pass_status
         FROM annotation a
         JOIN tagging_pass tp ON tp.id = a.pass_id
        WHERE a.id = $1 AND a.club_id = $2
        FOR UPDATE`,
      [body.annotation_id, clubId]
    );
    if (annRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "الحدث غير موجود" };
    }
    const ann = annRes.rows[0];

    // Pass owner only, pass open
    if (ann.pass_owner_id !== userId) {
      return { status: 403, error: "forbidden", error_ar: "المراجعة متاحة فقط لمالك الوسم" };
    }
    const signCheck = await c.query(
      "SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [ann.match_id, clubId]
    );
    if (signCheck.rows[0]?.action === "sign") {
      return { status: 400, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }
    if (ann.pass_status !== "open") {
      return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق" };
    }

    // Latest revision
    const revRes = await c.query(
      `SELECT * FROM annotation_revision WHERE annotation_id = $1 ORDER BY rev DESC LIMIT 1`,
      [body.annotation_id]
    );
    if (revRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المراجعة غير موجودة" };
    }
    const latestRev = revRes.rows[0];

    // Stale revision check (409)
    if (latestRev.rev !== body.expected_rev) {
      return { status: 409, error: "conflict", error_ar: "تعارض في إصدار المراجعة (stale revision)" };
    }

    // term_code may not change
    if (body.term_code && body.term_code !== latestRev.term_code) {
      return { status: 400, error: "term_code_immutable", error_ar: "لا يمكن تغيير رمز المصطلح أثناء التعديل" };
    }

    let nextPeriod = latestRev.period;
    let nextPeriodMs = latestRev.period_ms;
    if (body.video_ms !== undefined && body.video_ms !== Number(latestRev.video_ms)) {
      const nextVideoMs = body.video_ms;
      if (!Number.isFinite(nextVideoMs) || nextVideoMs < 0) {
        return { status: 400, error: "invalid_video_ms", error_ar: "وقت الفيديو غير صالح" };
      }
      const mediaRes = latestRev.media_asset_id
        ? await c.query(
            `SELECT duration_ms FROM media_asset WHERE id = $1 AND club_id = $2 AND duration_ms IS NOT NULL`,
            [latestRev.media_asset_id, clubId]
          )
        : await c.query(
            `SELECT duration_ms FROM media_asset
              WHERE match_id = $1 AND club_id = $2 AND kind IN ('original', 'proxy') AND duration_ms IS NOT NULL
              ORDER BY id ASC LIMIT 1`,
            [ann.match_id, clubId]
          );
      if (mediaRes.rows.length > 0 && nextVideoMs > Number(mediaRes.rows[0].duration_ms)) {
        return { status: 400, error: "capture_after_video_end", error_ar: "وقت الالتقاط بعد نهاية الفيديو" };
      }
      const latestSyncRes = await c.query(
        `SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1`,
        [ann.match_id, clubId]
      );
      const latestSyncId = latestSyncRes.rows[0]?.id ?? null;
      if (latestSyncId) {
        const exclRes = await c.query(
          `SELECT 1 FROM media_exclusion
            WHERE sync_set_id = $1 AND club_id = $2
              AND $3 >= start_video_ms AND $3 <= end_video_ms
            LIMIT 1`,
          [latestSyncId, clubId, nextVideoMs]
        );
        if (exclRes.rows.length > 0) {
          return { status: 400, error: "inside_exclusion", error_ar: "وقت الالتقاط يقع ضمن استبعاد أو إعادة عرض" };
        }
        const anchorsRes = await c.query(
          `SELECT period, kind, video_ms, period_ms
             FROM sync_anchor
            WHERE sync_set_id = $1 AND club_id = $2
            ORDER BY period, video_ms ASC`,
          [latestSyncId, clubId]
        );
        nextPeriodMs = derive(nextVideoMs, anchorsRes.rows);
        const latestAnchor = [...anchorsRes.rows].reverse().find((a) => Number(a.video_ms) <= nextVideoMs);
        if (latestAnchor) nextPeriod = Number(latestAnchor.period);
      } else {
        nextPeriodMs = null;
      }
    }

    const nextRev = latestRev.rev + 1;
    const newState = body.withdraw ? "withdrawn" : "active";

    let newRevRes;
    try {
      newRevRes = await c.query(
        `INSERT INTO annotation_revision (
           annotation_id, rev, state, video_ms, video_end_ms, period, period_ms,
           term_code, side, qualifiers, participants, links, context,
           location_state, x, y, end_x, end_y, note, reason, created_by, supersedes
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
         RETURNING id`,
        [
          ann.id,
          nextRev,
          newState,
          body.video_ms !== undefined ? body.video_ms : latestRev.video_ms,
          body.video_end_ms !== undefined ? body.video_end_ms : latestRev.video_end_ms,
          nextPeriod,
          nextPeriodMs,
          latestRev.term_code,
          latestRev.side,
          JSON.stringify(body.qualifiers || latestRev.qualifiers || {}),
          JSON.stringify(body.participants || latestRev.participants || {}),
          latestRev.links,
          latestRev.context,
          latestRev.location_state,
          latestRev.x,
          latestRev.y,
          latestRev.end_x,
          latestRev.end_y,
          body.note || latestRev.note,
          body.reason,
          userId,
          latestRev.id,
        ]
      );
    } catch (err: any) {
      if (err.code === "23505") {
        return { status: 409, error: "conflict", error_ar: "تعارض في إصدار المراجعة (stale revision)" };
      }
      throw err;
    }

    await auditLog(c, userId, clubId, body.withdraw ? "ANNOTATION_WITHDRAW" : "REVISE", "annotation_revision", newRevRes.rows[0].id);
    return {
      status: 200,
      data: {
        success: true,
        annotation_id: ann.id,
        rev: nextRev,
        revision_id: newRevRes.rows[0].id,
        state: newState,
      },
    };
  });
}

/**
 * coverage.declare (TG-06): Declares coverage for a pass (append-only on tg_coverage).
 * Pass owner only, pass open.
 */
export async function declareCoverage(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    pass_id: number;
    side: "own" | "opp";
    period: number;
    term_codes: string[];
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.pass_id || !body.side || !body.period || !Array.isArray(body.term_codes)) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات التغطية غير مكتملة" };
    }

    const passRes = await c.query("SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2", [body.pass_id, clubId]);
    if (passRes.rows.length === 0) return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    const pass = passRes.rows[0];

    if (pass.user_id !== userId) return { status: 403, error: "forbidden", error_ar: "التغطية متاحة لمالك الوسم فقط" };
    if (pass.status !== "open") return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق" };

    const res = await c.query(
      `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [clubId, body.pass_id, body.side, body.period, body.term_codes]
    );

    await auditLog(c, userId, clubId, "COVERAGE_DECLARE", "tg_coverage", res.rows[0].id);
    return { status: 200, data: { success: true, id: res.rows[0].id } };
  });
}

/**
 * pass.submit (TG-06): Submits a pass for QA review. Refused without coverage.
 * Pass owner only, pass open.
 * Per Pack §2.3 / lifecycle: in_review is written ONLY when the LAST OPEN pass is submitted
 * and current status is 'tagging'.
 */
export async function submitPass(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    pass_id: number;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.pass_id) return { status: 400, error: "invalid_request", error_ar: "معرف الوسم مطلوب" };

    const passRes = await c.query("SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2", [body.pass_id, clubId]);
    if (passRes.rows.length === 0) return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    const pass = passRes.rows[0];

    if (pass.user_id !== userId) return { status: 403, error: "forbidden", error_ar: "تسليم الوسم متاح لمالكه فقط" };
    if (pass.status !== "open") return { status: 400, error: "pass_not_open", error_ar: "الوسم تم تسليمه بالفعل أو تم إلغاؤه" };

    // Refused without coverage
    const covCheck = await c.query("SELECT 1 FROM tg_coverage WHERE pass_id = $1 AND club_id = $2 LIMIT 1", [body.pass_id, clubId]);
    if (covCheck.rows.length === 0) {
      return { status: 400, error: "coverage_required", error_ar: "لا يمكن تسليم الوسم دون تغطية معلنة" };
    }

    // Serialize last-open-pass detection per match by locking the match row
    await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE", [pass.match_id, clubId]);

    const upd = await c.query(
      "UPDATE tagging_pass SET status = 'submitted' WHERE id = $1 AND club_id = $2 AND status = 'open' RETURNING id",
      [body.pass_id, clubId]
    );
    if (upd.rowCount === 0) {
      return { status: 400, error: "pass_not_open", error_ar: "الوسم تم تسليمه بالفعل أو تم إلغاؤه" };
    }

    // Match status transition: write 'in_review' ONLY when the LAST OPEN pass is submitted
    // and the current match status is 'tagging'.
    const otherOpen = await c.query(
      "SELECT 1 FROM tagging_pass WHERE match_id = $1 AND club_id = $2 AND status = 'open' LIMIT 1",
      [pass.match_id, clubId]
    );
    const statusCheck = await c.query(
      "SELECT status FROM tg_match_status WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1",
      [pass.match_id, clubId]
    );
    const currentStatus = statusCheck.rows[0]?.status;

    if (otherOpen.rows.length === 0 && currentStatus === "tagging") {
      await c.query(
        `INSERT INTO tg_match_status (club_id, match_id, status, reason, changed_by)
         VALUES ($1, $2, 'in_review', 'Last open pass submitted for QA review', $3)`,
        [clubId, pass.match_id, userId]
      );
    }

    await auditLog(c, userId, clubId, "PASS_SUBMIT", "tagging_pass", body.pass_id);
    return { status: 200, data: { success: true, pass_id: body.pass_id, status: "submitted" } };
  });
}

/**
 * pass.abandon (TG-06): Marks a pass as abandoned. Reason required.
 * Pass owner only, pass open.
 */
export async function abandonPass(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    pass_id: number;
    reason: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!body.pass_id || !body.reason) {
      return { status: 400, error: "invalid_request", error_ar: "معرف الوسم وسبب الإلغاء مطلوبان" };
    }

    const passRes = await c.query("SELECT * FROM tagging_pass WHERE id = $1 AND club_id = $2", [body.pass_id, clubId]);
    if (passRes.rows.length === 0) return { status: 404, error: "not_found", error_ar: "الوسم غير موجود" };
    const pass = passRes.rows[0];

    if (pass.user_id !== userId) return { status: 403, error: "forbidden", error_ar: "إلغاء الوسم متاح لمالكه فقط" };
    if (pass.status !== "open") return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق بالفعل" };

    const upd = await c.query(
      "UPDATE tagging_pass SET status = 'abandoned', abandon_reason = $1 WHERE id = $2 AND club_id = $3 AND status = 'open' RETURNING id",
      [body.reason, body.pass_id, clubId]
    );
    if (upd.rowCount === 0) {
      return { status: 400, error: "pass_not_open", error_ar: "الوسم مغلق بالفعل" };
    }

    await auditLog(c, userId, clubId, "PASS_ABANDON", "tagging_pass", body.pass_id);
    return { status: 200, data: { success: true, pass_id: body.pass_id, status: "abandoned" } };
  });
}

/**
 * ── Phase 3c Admin Operations (Pack §4.1 Table) ───────────────
 */

/**
 * template.save (Phase 3c): expected_rev (409 on conflict), writes a new immutable tag_template_version
 * pinned to one taxonomy version; layout JSON must only reference term codes that exist in taxonomy.
 * Role: qa_lead
 */
export async function saveTemplate(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    tag_template_id?: number;
    name?: string;
    expected_rev: number;
    taxonomy_version_id?: number;
    layout_json: any;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (userRole !== "qa_lead") {
      return { status: 403, error: "forbidden", error_ar: "حفظ القالب متاح لقائد الجودة فقط" };
    }
    if (body.expected_rev === undefined || !body.layout_json) {
      return { status: 400, error: "invalid_request", error_ar: "بيانات القالب غير مكتملة" };
    }

    // 1. Resolve taxonomy_version_id first so layout terms validate against that version (#58)
    let taxVerId = body.taxonomy_version_id;
    if (!taxVerId) {
      const tvRes = await c.query("SELECT id FROM taxonomy_version ORDER BY id DESC LIMIT 1");
      taxVerId = tvRes.rows[0]?.id || 1;
    }

    const dbTermsRes = await c.query(
      "SELECT code FROM taxonomy_term WHERE taxonomy_version_id = $1",
      [taxVerId]
    );
    const validTerms =
      dbTermsRes.rows.length > 0
        ? new Set(dbTermsRes.rows.map((r: any) => String(r.code)))
        : new Set(Object.keys(getTaxonomyData().terms || {}));

    const extractTerms = (obj: any): string[] => {
      const found: string[] = [];
      if (!obj) return found;
      if (typeof obj === "string") return found;
      if (Array.isArray(obj)) {
        for (const item of obj) found.push(...extractTerms(item));
      } else if (typeof obj === "object") {
        if (obj.term) found.push(String(obj.term));
        if (obj.term_code) found.push(String(obj.term_code));
        if (Array.isArray(obj.terms)) {
          for (const t of obj.terms) if (typeof t === "string") found.push(t);
        }
        for (const k of Object.keys(obj)) {
          if (k !== "terms" && typeof obj[k] === "object") {
            found.push(...extractTerms(obj[k]));
          }
        }
      }
      return found;
    };

    const referencedTerms = extractTerms(body.layout_json);
    for (const t of referencedTerms) {
      if (!validTerms.has(t)) {
        return {
          status: 400,
          error: "invalid_term_code",
          error_ar: `المصطلح '${t}' غير معرف في نظام التصنيف المعتمد`,
        };
      }
    }

    // 2. Resolve template or create if needed
    let templateId = body.tag_template_id;
    if (!templateId) {
      const tName = body.name || `Template_${Date.now()}`;
      const tRes = await c.query(
        `INSERT INTO tag_template (club_id, name) VALUES ($1, $2) RETURNING id`,
        [clubId, tName]
      );
      templateId = tRes.rows[0].id;
    } else {
      const check = await c.query("SELECT id FROM tag_template WHERE id = $1 AND club_id = $2", [templateId, clubId]);
      if (check.rows.length === 0) return { status: 404, error: "not_found", error_ar: "القالب غير موجود" };
    }

    // 3. Check expected_rev against max version (409 on conflict)
    const verRes = await c.query(
      "SELECT COALESCE(MAX(version), 0) AS cur_ver FROM tag_template_version WHERE tag_template_id = $1 AND club_id = $2",
      [templateId, clubId]
    );
    const currentVer = Number(verRes.rows[0].cur_ver);
    if (currentVer !== body.expected_rev) {
      return { status: 409, error: "conflict", error_ar: "تعارض في إصدار القالب (expected_rev غير متطابق)" };
    }

    const nextVer = currentVer + 1;
    const insertRes = await c.query(
      `INSERT INTO tag_template_version (club_id, tag_template_id, taxonomy_version_id, version, layout_json, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [clubId, templateId, taxVerId, nextVer, JSON.stringify(body.layout_json), userId]
    );

    await auditLog(c, userId, clubId, "TEMPLATE_SAVE", "tag_template_version", insertRes.rows[0].id);
    return {
      status: 200,
      data: {
        success: true,
        tag_template_id: templateId,
        version: nextVer,
        version_id: insertRes.rows[0].id,
      },
    };
  });
}

/**
 * taxonomy.freeze (Phase 3c): Freezes the draft version (status frozen, who and when).
 * Refused if already frozen (400 already_frozen). After freezing, pass.open no longer needs purpose trial.
 * Role: qa_lead
 */
export async function freezeTaxonomy(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    version_id?: number;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (userRole !== "qa_lead") {
      return { status: 403, error: "forbidden", error_ar: "تجميد التصنيف متاح لقائد الجودة فقط" };
    }

    let tv;
    if (body.version_id) {
      const res = await c.query("SELECT * FROM taxonomy_version WHERE id = $1", [body.version_id]);
      if (res.rows.length === 0) return { status: 404, error: "not_found", error_ar: "إصدار التصنيف غير موجود" };
      tv = res.rows[0];
    } else {
      const res = await c.query("SELECT * FROM taxonomy_version ORDER BY id DESC LIMIT 1");
      if (res.rows.length === 0) return { status: 404, error: "not_found", error_ar: "لا يوجد إصدار تصنيف مسجل" };
      tv = res.rows[0];
    }

    if (tv.status === "frozen") {
      return { status: 400, error: "already_frozen", error_ar: "إصدار التصنيف مجمد بالفعل" };
    }

    const updated = await c.query(
      `UPDATE taxonomy_version
          SET status = 'frozen', frozen_at = NOW(), frozen_by = $1
        WHERE id = $2
        RETURNING *`,
      [userId, tv.id]
    );

    await auditLog(c, userId, clubId, "TAXONOMY_FREEZE", "taxonomy_version", tv.id);
    return {
      status: 200,
      data: {
        success: true,
        version_id: tv.id,
        version: tv.version,
        status: "frozen",
        frozen_at: updated.rows[0].frozen_at,
      },
    };
  });
}

/**
 * invite (Phase 3c): creates a tg_invite with a random token whose SHA-256 hash is stored
 * (never the token), an expiry, a role; the token is returned once and never logged.
 * Roles: qa_lead, admin
 */
export async function createInvite(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    email: string;
    role: Role;
    expires_in_days?: number;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!["qa_lead", "admin"].includes(userRole)) {
      return { status: 403, error: "forbidden", error_ar: "إنشاء الدعوة متاح للمسؤول وقائد الجودة فقط" };
    }
    if (!body.email || !body.role || !ROLES.includes(body.role)) {
      return { status: 400, error: "invalid_request", error_ar: "البريد الإلكتروني والدور المطلوبان غير صالحين" };
    }
    // Round 1a delegation rule: qa_lead may invite only annotator/analyst; only admin may invite qa_lead or admin
    const QA_LEAD_INVITEABLE: Role[] = ["annotator", "analyst"];
    if (userRole === "qa_lead" && !QA_LEAD_INVITEABLE.includes(body.role)) {
      return { status: 403, error: "forbidden", error_ar: "قائد الجودة يمكنه دعوة المصنفين والمحللين فقط" };
    }

    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    const days = body.expires_in_days || 7;

    const res = await c.query(
      `INSERT INTO tg_invite (club_id, email, role, token_hash, expires_at, created_by)
       VALUES ($1, $2, $3, $4, NOW() + ($5 || ' days')::interval, $6)
       RETURNING id, expires_at`,
      [clubId, body.email.toLowerCase().trim(), body.role, tokenHash, String(days), userId]
    );

    await auditLog(c, userId, clubId, "INVITE_CREATE", "tg_invite", res.rows[0].id);
    return {
      status: 200,
      data: {
        success: true,
        id: res.rows[0].id,
        email: body.email,
        role: body.role,
        token: rawToken, // returned ONCE to client
        expires_at: res.rows[0].expires_at,
      },
    };
  });
}

/**
 * assign (Phase 3c): tg_assignment with role and workload hours (decimal hours, store.ts:706).
 * Role: qa_lead
 */
export async function assignWork(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    match_id: number;
    user_id: number;
    role?: Role;
    workload_hours?: number;
    due_date?: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (userRole !== "qa_lead") {
      return { status: 403, error: "forbidden", error_ar: "التعيين متاح لقائد الجودة فقط" };
    }
    if (!body.match_id || !body.user_id) {
      return { status: 400, error: "invalid_request", error_ar: "معرف المباراة ومعرف المستخدم مطلوبان" };
    }

    const matchCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [body.match_id, clubId]);
    if (matchCheck.rows.length === 0) return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };

    const userCheck = await c.query("SELECT id FROM users WHERE id = $1", [body.user_id]);
    if (userCheck.rows.length === 0) return { status: 404, error: "not_found", error_ar: "المستخدم غير موجود" };

    const role = body.role || "annotator";
    const hours = body.workload_hours !== undefined ? body.workload_hours : null;

    const res = await c.query(
      `INSERT INTO tg_assignment (club_id, match_id, user_id, role, workload_hours, due_date)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [clubId, body.match_id, body.user_id, role, hours, body.due_date || null]
    );

    await auditLog(c, userId, clubId, "ASSIGN", "tg_assignment", res.rows[0].id);
    return {
      status: 200,
      data: {
        success: true,
        id: res.rows[0].id,
        match_id: body.match_id,
        user_id: body.user_id,
        role,
        workload_hours: hours,
      },
    };
  });
}

/**
 * unassign (Phase 3c): removes tg_assignment.
 * (Checked migration: tg_assignment is mutable, not in the 26 append-only tables).
 * Role: qa_lead
 */
export async function unassignWork(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    assignment_id?: number;
    match_id?: number;
    user_id?: number;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (userRole !== "qa_lead") {
      return { status: 403, error: "forbidden", error_ar: "إلغاء التعيين متاح لقائد الجودة فقط" };
    }
    if (!body.assignment_id && (!body.match_id || !body.user_id)) {
      return { status: 400, error: "invalid_request", error_ar: "معرف التعيين أو معرف المباراة والمستخدم مطلوبان" };
    }

    let delRes;
    if (body.assignment_id) {
      delRes = await c.query("DELETE FROM tg_assignment WHERE id = $1 AND club_id = $2 RETURNING id", [body.assignment_id, clubId]);
    } else {
      delRes = await c.query("DELETE FROM tg_assignment WHERE match_id = $1 AND user_id = $2 AND club_id = $3 RETURNING id", [
        body.match_id,
        body.user_id,
        clubId,
      ]);
    }

    if (delRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "التعيين غير موجود" };
    }

    await auditLog(c, userId, clubId, "UNASSIGN", "tg_assignment", delRes.rows[0].id);
    return { status: 200, data: { success: true, unassigned: true, id: delRes.rows[0].id } };
  });
}

/**
 * profile.note (Phase 3c): Note on a tagger profile.
 * Role: qa_lead
 */
export async function setProfileNote(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    user_id: number;
    note: string;
  }
): Promise<StoreResult> {
  return withTenant(pool, clubId, async (c) => {
    if (userRole !== "qa_lead") {
      return { status: 403, error: "forbidden", error_ar: "إضافة ملاحظة على الملف الشخصي متاحة لقائد الجودة فقط" };
    }
    if (!body.user_id || body.note === undefined) {
      return { status: 400, error: "invalid_request", error_ar: "معرف المستخدم والملاحظة مطلوبان" };
    }

    const userCheck = await c.query("SELECT id FROM users WHERE id = $1", [body.user_id]);
    if (userCheck.rows.length === 0) return { status: 404, error: "not_found", error_ar: "المستخدم غير موجود" };

    const res = await c.query(
      `INSERT INTO tagger_profile (club_id, user_id, notes)
       VALUES ($1, $2, $3)
       ON CONFLICT (club_id, user_id) DO UPDATE SET notes = EXCLUDED.notes
       RETURNING id, user_id, notes`,
      [clubId, body.user_id, body.note]
    );

    await auditLog(c, userId, clubId, "PROFILE_NOTE", "tagger_profile", res.rows[0].id);
    return {
      status: 200,
      data: {
        success: true,
        user_id: body.user_id,
        notes: res.rows[0].notes,
      },
    };
  });
}
