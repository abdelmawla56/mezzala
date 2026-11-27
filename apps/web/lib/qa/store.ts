// apps/web/lib/qa/store.ts
/**
 * QA Operations Module implementing MEZZALA Developer Pack §4.2,
 * "Objects and roles", "Review rules (server-side)", "State machines", and "Corrections".
 *
 * Implements all GET ops for /api/qa:
 * - home: matches, active policy, tolerance (Pack §4.2)
 * - queue: review queue grouped by doubt tiers (disagreement, sample, standard) (Pack §4.2)
 * - item: one annotation item with revisions and decisions (Pack §4.2)
 * - adjudications: match adjudication list (Pack §4.2)
 * - policy: sample policies (Pack §4.2)
 * - sources: active rights, media, and AI models (Pack §4.2)
 * - agreement: agreement runs (Pack §4.2)
 * - signoff: sign-off checklist and history (Pack §4.2, snapshot.ts:47)
 * - snapshot: one event snapshot (Pack §4.2)
 * - run: read of stored analysis_run row (Pack §4.2)
 */

import pool from "../db.ts";
import { withTenant, type ClubId } from "../db/with-tenant.ts";
import type { Role } from "../tg/core.ts";

export interface QaResult<T = any> {
  status: number;
  data?: T;
  error?: string;
  error_ar?: string;
}

/**
 * home (Pack §4.2): Matches, active sample policy, and tolerances.
 * Allowed roles: annotator, qa_lead, analyst, admin.
 */
export async function getQaHome(clubId: ClubId, userId: number): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    // 1. Matches list with status and pass counts
    const matchesRes = await c.query(
      `SELECT m.id, m.code, m.match_date, m.competition, m.home_team_id, m.away_team_id,
              COALESCE(
                (SELECT status FROM tg_match_status WHERE match_id = m.id AND club_id = $1 ORDER BY id DESC LIMIT 1),
                'setup'
              ) AS status,
              (SELECT COUNT(*)::int FROM tagging_pass WHERE match_id = m.id AND club_id = $1) AS pass_count
         FROM tg_match m
        WHERE m.club_id = $1
        ORDER BY m.id DESC`,
      [clubId]
    );

    // 2. Active sample policy (latest row in qa_sample_policy)
    const policyRes = await c.query(
      `SELECT id, rate, kind, signer_a, signer_b, signed_at, created_at
         FROM qa_sample_policy
        WHERE club_id = $1
        ORDER BY id DESC LIMIT 1`,
      [clubId]
    );

    // 3. Current tolerance (latest row in qa_tolerance or default)
    const tolRes = await c.query(
      `SELECT id, time_ms, dist_m, created_by, created_at
         FROM qa_tolerance
        WHERE club_id = $1
        ORDER BY id DESC LIMIT 1`,
      [clubId]
    );

    const tolerance = tolRes.rows[0] || { time_ms: 1500, dist_m: 3.0 };

    return {
      status: 200,
      data: {
        matches: matchesRes.rows,
        active_policy: policyRes.rows[0] || null,
        tolerance,
      },
    };
  });
}

/**
 * queue (Pack §4.2): Review queue categorized by doubt tier.
 * Allowed roles: annotator, qa_lead, analyst.
 * Blindness rule: blind-pass holders can ONLY see revisions from their own pass.
 * Own revisions are flagged with isOwn = true.
 */
export async function getQaQueue(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  matchId: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!matchId) {
      return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
    }

    // 1. Validate match exists in tenant
    const matchCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 2. Blindness rule check: does current user hold a blind_second pass on this match?
    const blindPassCheck = await c.query(
      `SELECT id FROM tagging_pass
        WHERE match_id = $1 AND user_id = $2 AND club_id = $3 AND purpose = 'blind_second'`,
      [matchId, userId, clubId]
    );
    const isBlindHolder = blindPassCheck.rows.length > 0;
    const userBlindPassId = isBlindHolder ? blindPassCheck.rows[0].id : null;

    // 3. Query all candidate revisions for the queue
    let query = `
      SELECT a.id AS annotation_id, a.pass_id, a.kind, a.origin, a.created_by,
             ar.id AS revision_id, ar.rev, ar.term_code, ar.side, ar.video_ms, ar.period_ms,
             ar.state, ar.location_state, ar.qualifiers, ar.links, ar.created_at,
             qd.decision, qd.id AS decision_id,
             EXISTS (
               SELECT 1 FROM adjudication adj
                WHERE adj.match_id = a.match_id AND adj.club_id = $2
                  AND adj.status = 'open' AND a.id = ANY(adj.annotation_ids)
             ) AS has_open_adjudication
        FROM annotation a
        JOIN annotation_revision ar ON ar.annotation_id = a.id
        LEFT JOIN LATERAL (
          SELECT id, decision FROM qa_decision
           WHERE revision_id = ar.id AND club_id = $2
           ORDER BY id DESC LIMIT 1
        ) qd ON true
       WHERE a.match_id = $1 AND a.club_id = $2
    `;
    const params: any[] = [matchId, clubId];

    if (isBlindHolder) {
      // Blind pass holder can ONLY see revisions from their own blind pass
      query += ` AND a.pass_id = $3`;
      params.push(userBlindPassId);
    }

    query += ` ORDER BY ar.video_ms ASC, ar.id ASC`;

    const res = await c.query(query, params);

    // 4. Categorize by the six canonical doubt tiers (Pack lib/qa/queue.ts), in exact order:
    // unknown, duplicate, link, disagreement, ai (always empty — no AI in this build), sample
    const tiers: {
      unknown: any[];
      duplicate: any[];
      link: any[];
      disagreement: any[];
      ai: any[];
      sample: any[];
    } = {
      unknown: [],
      duplicate: [],
      link: [],
      disagreement: [],
      ai: [],
      sample: [],
    };

    const rows = res.rows;
    // Precompute potential duplicates (same term_code + side within 1500ms across distinct annotations)
    const duplicateAnnotationIds = new Set<number>();
    for (let i = 0; i < rows.length; i++) {
      for (let j = i + 1; j < rows.length; j++) {
        if (
          rows[i].annotation_id !== rows[j].annotation_id &&
          rows[i].term_code === rows[j].term_code &&
          rows[i].side === rows[j].side &&
          Math.abs(Number(rows[i].video_ms) - Number(rows[j].video_ms)) <= 1500
        ) {
          duplicateAnnotationIds.add(rows[i].annotation_id);
          duplicateAnnotationIds.add(rows[j].annotation_id);
        }
      }
    }

    for (const row of rows) {
      const isOwn = row.created_by === userId;
      const item: {
        annotation_id: number;
        revision_id: number;
        pass_id: number;
        rev: number;
        term_code: string;
        video_ms: number;
        period_ms: number | null;
        state: string;
        decision: string | null;
        isOwn: boolean;
        created_by: number;
        created_at: string;
        doubt_tier?: string;
      } = {
        annotation_id: row.annotation_id,
        revision_id: row.revision_id,
        pass_id: row.pass_id,
        rev: row.rev,
        term_code: row.term_code,
        video_ms: Number(row.video_ms),
        period_ms: row.period_ms !== null ? Number(row.period_ms) : null,
        state: row.state,
        decision: row.decision || null,
        isOwn,
        created_by: row.created_by,
        created_at: row.created_at,
      };

      const qualifiersStr = JSON.stringify(row.qualifiers || {});
      const hasUnknownVal =
        row.decision === "uncertain" ||
        row.location_state === "obscured" ||
        row.location_state === "off_camera" ||
        qualifiersStr.includes('"unknown"');
      const hasLinkIssue =
        row.state === "withdrawn" ||
        (Array.isArray(row.links) && row.links.length > 0 && row.state !== "active");
      const hasDisagreement =
        row.decision === "escalate" ||
        row.decision === "reject" ||
        Boolean(row.has_open_adjudication);

      if (hasUnknownVal) {
        item.doubt_tier = "unknown";
        tiers.unknown.push(item);
      } else if (duplicateAnnotationIds.has(row.annotation_id)) {
        item.doubt_tier = "duplicate";
        tiers.duplicate.push(item);
      } else if (hasLinkIssue) {
        item.doubt_tier = "link";
        tiers.link.push(item);
      } else if (hasDisagreement) {
        item.doubt_tier = "disagreement";
        tiers.disagreement.push(item);
      } else {
        // Note: 'ai' tier is preserved in the response object and always empty (no AI in this build).
        item.doubt_tier = "sample";
        tiers.sample.push(item);
      }
    }

    const orderedItems = [
      ...tiers.unknown,
      ...tiers.duplicate,
      ...tiers.link,
      ...tiers.disagreement,
      ...tiers.ai,
      ...tiers.sample,
    ];

    return {
      status: 200,
      data: {
        match_id: matchId,
        is_blind_filtered: isBlindHolder,
        total_items: orderedItems.length,
        tier_order: ["unknown", "duplicate", "link", "disagreement", "ai", "sample"],
        items: orderedItems,
        tiers,
      },
    };
  });
}

/**
 * item (Pack §4.2): Detail of one annotation, its revisions, and its QA decisions.
 * Allowed roles: annotator, qa_lead, analyst.
 * Blindness rule: blind-pass holder cannot view annotations from opposing passes.
 */
export async function getQaItem(
  clubId: ClubId,
  userId: number,
  itemId: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!itemId) {
      return { status: 400, error: "item_id_required", error_ar: "معرف العنصر مطلوب" };
    }

    // 1. Fetch annotation
    const annRes = await c.query(
      `SELECT a.*, p.purpose AS pass_purpose
         FROM annotation a
         JOIN tagging_pass p ON p.id = a.pass_id
        WHERE a.id = $1 AND a.club_id = $2`,
      [itemId, clubId]
    );

    if (annRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "العنصر غير موجود" };
    }
    const ann = annRes.rows[0];

    // 2. Blindness rule check
    const blindPassCheck = await c.query(
      `SELECT id FROM tagging_pass
        WHERE match_id = $1 AND user_id = $2 AND club_id = $3 AND purpose = 'blind_second'`,
      [ann.match_id, userId, clubId]
    );
    if (blindPassCheck.rows.length > 0) {
      const userBlindPassId = blindPassCheck.rows[0].id;
      if (ann.pass_id !== userBlindPassId) {
        return {
          status: 403,
          error: "forbidden",
          error_ar: "لا يمكن لحامل الوسم الأعمى الاطلاع على وسوم أخرى",
        };
      }
    }

    // 3. Fetch revisions with isOwn flag
    const revsRes = await c.query(
      `SELECT ar.*, (a.created_by = $2) AS is_own
         FROM annotation_revision ar
         JOIN annotation a ON a.id = ar.annotation_id
        WHERE ar.annotation_id = $1 AND ar.club_id = $3
        ORDER BY ar.rev ASC`,
      [itemId, userId, clubId]
    );

    // 4. Fetch decisions
    const decRes = await c.query(
      `SELECT qd.*, u.name AS decider_name
         FROM qa_decision qd
         JOIN users u ON u.id = qd.decided_by
        WHERE qd.annotation_id = $1 AND qd.club_id = $2
        ORDER BY qd.id ASC`,
      [itemId, clubId]
    );

    return {
      status: 200,
      data: {
        annotation: ann,
        revisions: revsRes.rows.map((r) => ({
          ...r,
          video_ms: Number(r.video_ms),
          period_ms: r.period_ms !== null ? Number(r.period_ms) : null,
          isOwn: r.is_own,
        })),
        decisions: decRes.rows,
      },
    };
  });
}

/**
 * adjudications (Pack §4.2): List of adjudications on the match.
 * Allowed roles: annotator, qa_lead, analyst.
 */
export async function getQaAdjudications(
  clubId: ClubId,
  matchId?: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (matchId) {
      const mCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
      if (mCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    let query = `
      SELECT adj.*, u.name AS ruler_name
        FROM adjudication adj
        LEFT JOIN users u ON u.id = adj.ruled_by
       WHERE adj.club_id = $1
    `;
    const params: any[] = [clubId];
    if (matchId) {
      query += ` AND adj.match_id = $2`;
      params.push(matchId);
    }
    query += ` ORDER BY adj.id DESC`;

    const res = await c.query(query, params);
    return { status: 200, data: res.rows };
  });
}

/**
 * policy (Pack §4.2): Sample policies history and current active policy.
 * Allowed roles: qa_lead, admin.
 */
export async function getQaPolicy(clubId: ClubId): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT p.*, ua.name AS signer_a_name, ub.name AS signer_b_name
         FROM qa_sample_policy p
         JOIN users ua ON ua.id = p.signer_a
         JOIN users ub ON ub.id = p.signer_b
        WHERE p.club_id = $1
        ORDER BY p.id DESC`,
      [clubId]
    );

    return {
      status: 200,
      data: {
        active_policy: res.rows[0] || null,
        policies: res.rows,
      },
    };
  });
}

/**
 * sources (Pack §4.2): Rights records, media assets, and AI models.
 * Allowed roles: qa_lead, admin.
 */
export async function getQaSources(clubId: ClubId, matchId?: number): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (matchId) {
      const mCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
      if (mCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    const rightsRes = await c.query(
      `SELECT * FROM rights_record WHERE club_id = $1 ${matchId ? "AND match_id = $2" : ""} ORDER BY id DESC`,
      matchId ? [clubId, matchId] : [clubId]
    );

    const mediaRes = await c.query(
      `SELECT * FROM media_asset WHERE club_id = $1 ${matchId ? "AND match_id = $2" : ""} ORDER BY id DESC`,
      matchId ? [clubId, matchId] : [clubId]
    );

    const modelsRes = await c.query(
      `SELECT * FROM ai_model WHERE club_id = $1 ORDER BY id DESC`,
      [clubId]
    );

    return {
      status: 200,
      data: {
        rights_records: rightsRes.rows,
        media_assets: mediaRes.rows,
        ai_models: modelsRes.rows,
      },
    };
  });
}

/**
 * agreement (Pack §4.2): Agreement runs between passes.
 * Allowed role: qa_lead only.
 */
export async function getQaAgreement(clubId: ClubId, matchId?: number): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (matchId) {
      const mCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
      if (mCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    let query = `
      SELECT ar.*, pa.purpose AS pass_a_purpose, pb.purpose AS pass_b_purpose, u.name AS runner_name
        FROM agreement_run ar
        JOIN tagging_pass pa ON pa.id = ar.pass_a_id
        LEFT JOIN tagging_pass pb ON pb.id = ar.pass_b_id
        LEFT JOIN users u ON u.id = ar.run_by
       WHERE ar.club_id = $1
    `;
    const params: any[] = [clubId];
    if (matchId) {
      query += ` AND ar.match_id = $2`;
      params.push(matchId);
    }
    query += ` ORDER BY ar.id DESC`;

    const res = await c.query(query, params);
    return { status: 200, data: res.rows };
  });
}

/**
 * signoff (Pack §4.2, snapshot.ts:47): Sign-off checklist calculation and history.
 * Allowed roles: qa_lead, analyst, admin.
 *
 * Computes exact checklist items:
 * - passes_submitted (blocking): all passes are submitted (no open passes).
 * - coverage_declared (blocking): all submitted passes have coverage declared.
 * - counting_assigned (blocking): every covered (side, period, term) cell has a counting pass assigned in counting_assignment (latest wins).
 * - queue_empty (blocking): a QA decision exists on every revision of the COUNTING passes (effectively 100% review; snapshot.ts:47).
 * - adjudications_closed (blocking): zero open adjudications on the match.
 * - sampling_policy (blocking): an active qa_sample_policy row exists.
 * - minors_declared (non-blocking): minors status declared for both sides.
 */
export async function getQaSignoff(clubId: ClubId, matchId: number): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!matchId) {
      return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
    }

    const matchCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 1. passes_submitted
    const passRes = await c.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE status = 'submitted')::int AS submitted,
              COUNT(*) FILTER (WHERE status = 'open')::int AS open_count
         FROM tagging_pass
        WHERE match_id = $1 AND club_id = $2`,
      [matchId, clubId]
    );
    const totalPasses = passRes.rows[0].total;
    const openPasses = passRes.rows[0].open_count;
    const passesSubmitted = totalPasses > 0 && openPasses === 0;

    // 2. coverage_declared
    const uncovRes = await c.query(
      `SELECT p.id
         FROM tagging_pass p
         LEFT JOIN tg_coverage cov ON cov.pass_id = p.id AND cov.club_id = $2
        WHERE p.match_id = $1 AND p.club_id = $2 AND p.status = 'submitted' AND cov.id IS NULL`,
      [matchId, clubId]
    );
    const submittedPasses = passRes.rows[0].submitted;
    const coverageDeclared = submittedPasses > 0 && uncovRes.rows.length === 0;

    // 3. counting_assigned
    // Get all distinct covered cells (side, period, term_code)
    const coveredCellsRes = await c.query(
      `SELECT DISTINCT cov.side, cov.period, unnest(cov.term_codes) AS term_code
         FROM tg_coverage cov
         JOIN tagging_pass p ON p.id = cov.pass_id
        WHERE p.match_id = $1 AND p.club_id = $2 AND p.status = 'submitted'`,
      [matchId, clubId]
    );
    const coveredCells = coveredCellsRes.rows;

    let countingAssigned = false;
    if (coveredCells.length > 0) {
      // Check each covered cell exists in counting_assignment
      const assignRes = await c.query(
        `SELECT DISTINCT side, period, term_code, pass_id
           FROM counting_assignment
          WHERE match_id = $1 AND club_id = $2`,
        [matchId, clubId]
      );
      const assignedSet = new Set(assignRes.rows.map((r) => `${r.side}:${r.period}:${r.term_code}`));
      countingAssigned = coveredCells.every((cell) => assignedSet.has(`${cell.side}:${cell.period}:${cell.term_code}`));
    }

    // 4. queue_empty: a QA decision exists on every revision of the COUNTING passes (snapshot.ts:47)
    let queueEmpty = false;
    const countingPassesRes = await c.query(
      `SELECT DISTINCT pass_id
         FROM counting_assignment
        WHERE match_id = $1 AND club_id = $2`,
      [matchId, clubId]
    );
    const countingPassIds = countingPassesRes.rows.map((r) => r.pass_id);

    if (countingPassIds.length > 0) {
      const unreviewedCountingRes = await c.query(
        `SELECT ar.id
           FROM annotation a
           JOIN annotation_revision ar ON ar.annotation_id = a.id
           LEFT JOIN qa_decision qd ON qd.revision_id = ar.id AND qd.club_id = $2
          WHERE a.pass_id = ANY($1::int[]) AND a.club_id = $2 AND qd.id IS NULL`,
        [countingPassIds, clubId]
      );
      queueEmpty = unreviewedCountingRes.rows.length === 0;
    }

    // 5. adjudications_closed
    const openAdjRes = await c.query(
      `SELECT 1 FROM adjudication
        WHERE match_id = $1 AND club_id = $2 AND status = 'open'
        LIMIT 1`,
      [matchId, clubId]
    );
    const adjudicationsClosed = openAdjRes.rows.length === 0;

    // 6. sampling_policy: active qa_sample_policy row exists
    const policyRes = await c.query(
      `SELECT 1 FROM qa_sample_policy WHERE club_id = $1 LIMIT 1`,
      [clubId]
    );
    const samplingPolicyActive = policyRes.rows.length > 0;

    // 7. minors_declared (non-blocking)
    const minorsRes = await c.query(
      `SELECT COUNT(DISTINCT side)::int AS count
         FROM tg_minors
        WHERE match_id = $1 AND club_id = $2`,
      [matchId, clubId]
    );
    const minorsDeclared = minorsRes.rows[0].count >= 2;

    const checklist = {
      blocking: {
        passes_submitted: passesSubmitted,
        coverage_declared: coverageDeclared,
        counting_assigned: countingAssigned,
        queue_empty: queueEmpty,
        adjudications_closed: adjudicationsClosed,
        sampling_policy: samplingPolicyActive,
      },
      non_blocking: {
        minors_declared: minorsDeclared,
      },
    };

    const canSign = Object.values(checklist.blocking).every(Boolean);

    // History
    const historyRes = await c.query(
      `SELECT s.*, u.name AS signer_name
         FROM match_signoff s
         JOIN users u ON u.id = s.signed_by
        WHERE s.match_id = $1 AND s.club_id = $2
        ORDER BY s.id DESC`,
      [matchId, clubId]
    );

    return {
      status: 200,
      data: {
        match_id: matchId,
        can_sign: canSign,
        checklist,
        history: historyRes.rows,
      },
    };
  });
}

/**
 * snapshot (Pack §4.2): Fetch stored event_snapshot row.
 * Allowed roles: qa_lead, analyst, admin.
 */
export async function getQaSnapshot(
  clubId: ClubId,
  matchId: number,
  snapshotId?: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!matchId && !snapshotId) {
      return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
    }

    if (matchId) {
      const matchCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
      if (matchCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    let query = `
      SELECT s.*, u.name AS creator_name
        FROM event_snapshot s
        LEFT JOIN users u ON u.id = s.created_by
       WHERE s.club_id = $1
    `;
    const params: any[] = [clubId];

    if (snapshotId) {
      query += ` AND s.id = $2`;
      params.push(snapshotId);
    } else {
      query += ` AND s.match_id = $2`;
      params.push(matchId);
    }

    query += ` ORDER BY s.id DESC LIMIT 1`;

    const res = await c.query(query, params);
    if (res.rows.length === 0) {
      return { status: 200, data: { snapshot: null } };
    }

    return { status: 200, data: { snapshot: res.rows[0] } };
  });
}

/**
 * run (Pack §4.2): Reads one stored analysis_run row.
 * Allowed roles: qa_lead, analyst, admin, annotator.
 */
export async function getQaRun(
  clubId: ClubId,
  runId: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!runId) {
      return { status: 400, error: "run_id_required", error_ar: "معرف التشغيل مطلوب" };
    }

    const res = await c.query(
      `SELECT * FROM analysis_run WHERE id = $1 AND club_id = $2`,
      [runId, clubId]
    );

    if (res.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "تشغيل التحليل غير موجود" };
    }

    return { status: 200, data: { run: res.rows[0] } };
  });
}
