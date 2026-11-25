// apps/web/lib/tagging/store.ts
/**
 * Tag Store module implementing MEZZALA Developer Pack §4.1:
 * Database query functions for /api/tagging GET operations under tenant isolation.
 * Every query runs inside withTenant() with forced RLS and defense-in-depth club_id filter.
 */

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pool from "../db.ts";
import { withTenant, type ClubId } from "../db/with-tenant.ts";
import type { Role } from "../tg/core.ts";
import { derive } from "./time.ts";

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
              EXISTS(SELECT 1 FROM match_signoff ms WHERE ms.match_id = m.id AND ms.club_id = $1) AS signed,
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
export async function getMatchDetail(clubId: ClubId, matchId: number): Promise<StoreResult> {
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

    const lineups = await c.query(`SELECT * FROM tg_lineup WHERE match_id = $1 AND club_id = $2 ORDER BY side, starter DESC, shirt`, [matchId, clubId]);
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
    const assets = await c.query(`SELECT * FROM media_asset WHERE match_id = $1 AND club_id = $2 ORDER BY id`, [matchId, clubId]);
    const passes = await c.query(`SELECT * FROM tagging_pass WHERE match_id = $1 AND club_id = $2 ORDER BY id`, [matchId, clubId]);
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
        assets: assets.rows,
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

    // 2. Fetch sync anchors for dynamic period_ms re-derivation
    const anchorsRes = await c.query(
      `SELECT sa.period, sa.kind, sa.video_ms, sa.period_ms
         FROM sync_anchor sa
         JOIN sync_set ss ON ss.id = sa.sync_set_id
        WHERE ss.match_id = $1 AND ss.club_id = $2
        ORDER BY sa.period, sa.video_ms ASC`,
      [matchId, clubId]
    );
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
    const annotations = res.rows.map((row) => {
      const derivedPeriodMs = derive(Number(row.video_ms), anchors);
      return {
        ...row,
        period_ms: derivedPeriodMs !== null ? derivedPeriodMs : (row.period_ms !== null ? Number(row.period_ms) : Number(row.video_ms)),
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
         LEFT JOIN tagger_profile tp ON tp.user_id = u.id
        WHERE u.role IN ('annotator', 'qa_lead', 'analyst')
        ORDER BY u.name ASC`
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
              EXISTS(SELECT 1 FROM match_signoff ms WHERE ms.match_id = m.id AND ms.club_id = $1) AS is_signed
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
         LEFT JOIN tagger_profile tp ON tp.user_id = u.id
        WHERE u.id = $1`,
      [targetUserId]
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
          events_per_hour: 45.0, // Baseline pilot estimate (Pack §4.1)
          correction_rate: 0.04, // Baseline pilot tolerance (Pack §4.1)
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

    let matchId = body.match_id;
    if (matchId) {
      await c.query(
        `UPDATE tg_match
            SET match_date = $1, home_team_id = $2, away_team_id = $3,
                competition = COALESCE($4, competition), venue = COALESCE($5, venue),
                round = COALESCE($6, round)
          WHERE id = $7 AND club_id = $8`,
        [body.match_date, body.home_team_id, body.away_team_id, body.competition, body.venue, body.round, matchId, clubId]
      );
    } else {
      const code = body.code || `MATCH_${Date.now()}`;
      const res = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, home_team_id, away_team_id, competition, venue, round, pitch_length_m, pitch_width_m, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'setup')
         RETURNING id`,
        [clubId, code, body.match_date, body.home_team_id, body.away_team_id, body.competition || "League", body.venue, body.round, body.pitch_length_m, body.pitch_width_m]
      );
      matchId = res.rows[0].id;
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
    if (!body.match_id || !body.side || body.expected_version === undefined || !Array.isArray(body.players)) {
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
    let labels_dropped = false;
    if (body.side === "opp") {
      const minorsCheck = await c.query(
        `SELECT status FROM tg_minors
          WHERE match_id = $1 AND side = 'opp' AND club_id = $2
          ORDER BY id DESC LIMIT 1`,
        [body.match_id, clubId]
      );
      if (minorsCheck.rows.length > 0 && minorsCheck.rows[0].status === "present") {
        labels_dropped = true;
      }
    }

    const nextVersion = currentVersion + 1;

    // Append-only INSERT into tg_lineup
    for (const p of body.players) {
      const label = labels_dropped ? `P${p.shirt ?? p.player_key}` : p.label;
      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, position_code, starter)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
        [clubId, body.match_id, body.side, nextVersion, p.shirt ?? null, label, p.player_key, p.position_code ?? null, p.starter ?? true]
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
    return { status: 200, data: { ok: true, success: true, withdrawn: true, withdrawn_id: orig.id, withdrawal_id: res.rows[0].id } };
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
