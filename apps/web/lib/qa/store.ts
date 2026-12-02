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

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import pool from "../db.ts";
import { withTenant, type ClubId } from "../db/with-tenant.ts";
import type { Role } from "../tg/core.ts";
import { derive } from "../tagging/time.ts";
import { isQaPassed, canonicalSnapshotDigest } from "./qa-passed.ts";
import { matchPasses, MATCHER_VERSION, type AgreementEvent } from "./agreement.ts";
import { computeMatchMetrics, ENGINE_VERSION } from "./metrics.ts";

let _taxonomyCache: any = null;
function getTaxonomyFieldsData() {
  if (!_taxonomyCache) {
    const __dirname = path.dirname(fileURLToPath(import.meta.url));
    const p = path.resolve(__dirname, "../../data/taxonomy-fields.json");
    _taxonomyCache = JSON.parse(readFileSync(p, "utf8"));
  }
  return _taxonomyCache;
}

export interface QaResult<T = any> {
  status: number;
  data?: T;
  error?: string;
  error_ar?: string;
  problems?: any[];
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
        JOIN LATERAL (
          SELECT * FROM annotation_revision r
           WHERE r.annotation_id = a.id AND r.club_id = $2
           ORDER BY r.rev DESC LIMIT 1
        ) ar ON TRUE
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
    // Precompute potential duplicates in O(n) (same term_code + side within 1500ms across distinct annotations)
    const duplicateAnnotationIds = new Set<number>();
    const prevByGroup = new Map<string, { annotation_id: number; video_ms: number }>();
    for (const row of rows) {
      const key = `${row.term_code}\0${row.side}`;
      const vm = Number(row.video_ms);
      const prev = prevByGroup.get(key);
      if (prev && prev.annotation_id !== row.annotation_id && Math.abs(vm - prev.video_ms) <= 1500) {
        duplicateAnnotationIds.add(prev.annotation_id);
        duplicateAnnotationIds.add(row.annotation_id);
      }
      prevByGroup.set(key, { annotation_id: row.annotation_id, video_ms: vm });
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

    // 3. Fetch revisions with isOwn flag (from revision's created_by, not annotation's author)
    const revsRes = await c.query(
      `SELECT ar.*, (ar.created_by = $2) AS is_own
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
  userId: number,
  matchId?: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (matchId) {
      const mCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
      if (mCheck.rows.length === 0) {
        return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
      }
    }

    // Blindness check: a blind_second pass holder cannot see adjudication questions or annotation_ids from opposing passes
    const blindRes = await c.query(
      `SELECT id, match_id FROM tagging_pass
        WHERE user_id = $1 AND club_id = $2 AND purpose = 'blind_second'${matchId ? " AND match_id = $3" : ""}`,
      matchId ? [userId, clubId, matchId] : [userId, clubId]
    );
    const blindByMatch = new Map<number, number>();
    for (const r of blindRes.rows) {
      blindByMatch.set(Number(r.match_id), Number(r.id));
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
    if (blindByMatch.size === 0) {
      return { status: 200, data: res.rows };
    }

    // Filter out any adjudication referencing annotations outside the requester's own blind pass
    const filtered: any[] = [];
    for (const adj of res.rows) {
      const ownBlindPassId = blindByMatch.get(Number(adj.match_id));
      if (!ownBlindPassId) {
        filtered.push(adj);
        continue;
      }
      const annIds: number[] = Array.isArray(adj.annotation_ids) ? adj.annotation_ids : [];
      if (annIds.length === 0) continue;
      const otherRes = await c.query(
        `SELECT 1 FROM annotation WHERE id = ANY($1::int[]) AND club_id = $2 AND pass_id <> $3 LIMIT 1`,
        [annIds, clubId, ownBlindPassId]
      );
      if (otherRes.rows.length === 0) {
        filtered.push(adj);
      }
    }
    return { status: 200, data: filtered };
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

    const pendingRes = await c.query(
      `SELECT qps.*, u.name AS signer_name
         FROM qa_pending_signature qps
         JOIN users u ON u.id = qps.signer_id
        WHERE qps.club_id = $1
          AND qps.kind = 'sample_policy'
          AND NOT EXISTS (
            SELECT 1 FROM audit_log al
             WHERE al.club_id = qps.club_id
               AND al.action = 'QA_POLICY_SIGN'
               AND (al.payload->>'pending_id')::int = qps.id
          )
        ORDER BY qps.id DESC`,
      [clubId]
    );

    return {
      status: 200,
      data: {
        active_policy: res.rows[0] || null,
        policies: res.rows,
        pending_proposals: pendingRes.rows,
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
async function getLatestCountingPassIds(c: PoolClient, clubId: ClubId, matchId: number) {
  const assignRes = await c.query(
    `SELECT DISTINCT ON (side, period, term_code)
            side, period, term_code, pass_id
       FROM counting_assignment
      WHERE match_id = $1 AND club_id = $2
      ORDER BY side, period, term_code, id DESC`,
    [matchId, clubId]
  );
  const assignedMap = new Map<string, number>();
  for (const r of assignRes.rows) {
    assignedMap.set(`${r.side}:${r.period}:${r.term_code}`, Number(r.pass_id));
  }
  const countingPassIds = Array.from(new Set(Array.from(assignedMap.values())));
  return { assignedMap, countingPassIds };
}

async function computeSignoffState(c: PoolClient, clubId: ClubId, matchId: number) {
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

  // 3. counting_assigned (latest row per (side, period, term_code) cell wins)
  const coveredCellsRes = await c.query(
    `SELECT DISTINCT cov.side, cov.period, unnest(cov.term_codes) AS term_code
       FROM tg_coverage cov
       JOIN tagging_pass p ON p.id = cov.pass_id
      WHERE p.match_id = $1 AND p.club_id = $2 AND p.status = 'submitted'`,
    [matchId, clubId]
  );
  const coveredCells = coveredCellsRes.rows;

  const { assignedMap, countingPassIds } = await getLatestCountingPassIds(c, clubId, matchId);
  const countingAssigned =
    coveredCells.length > 0 &&
    coveredCells.every((cell) => assignedMap.has(`${cell.side}:${cell.period}:${cell.term_code}`));

  // 4. queue_empty: every latest active revision in the COUNTING passes satisfies isQaPassed()
  let queueEmpty = false;
  if (countingPassIds.length > 0) {
    const revRes = await c.query(
      `SELECT a.id AS ann_id, a.origin, a.pass_id, a.created_by AS ann_created_by,
              ar.id AS rev_id, ar.annotation_id, ar.rev, ar.state, ar.term_code, ar.side,
              ar.video_ms, ar.period, ar.period_ms, ar.qualifiers, ar.participants,
              ar.created_by AS rev_created_by, ar.supersedes,
              ld.decision AS latest_decision, ld.decided_by AS latest_decided_by
         FROM annotation a
         JOIN LATERAL (
           SELECT * FROM annotation_revision r
            WHERE r.annotation_id = a.id AND r.club_id = $2
            ORDER BY r.rev DESC LIMIT 1
         ) ar ON TRUE
         LEFT JOIN LATERAL (
           SELECT d.decision, d.decided_by
             FROM qa_decision d
            WHERE d.revision_id = ar.id AND d.club_id = $2
            ORDER BY d.id DESC LIMIT 1
         ) ld ON TRUE
        WHERE a.pass_id = ANY($1::int[])
          AND a.club_id = $2
          AND ar.state = 'active'`,
      [countingPassIds, clubId]
    );
    const countingRows = revRes.rows.filter((r) => {
      const cellPeriod = r.period !== null && r.period !== undefined ? Number(r.period) : 1;
      return assignedMap.get(`${r.side}:${cellPeriod}:${r.term_code}`) === Number(r.pass_id);
    });
    queueEmpty = countingRows.every((r) =>
      isQaPassed(
        {
          id: Number(r.rev_id),
          annotation_id: Number(r.annotation_id),
          rev: Number(r.rev),
          state: r.state,
          term_code: r.term_code,
          side: r.side,
          video_ms: Number(r.video_ms),
          period: r.period !== null ? Number(r.period) : null,
          period_ms: r.period_ms !== null ? Number(r.period_ms) : null,
          qualifiers: r.qualifiers || {},
          participants: r.participants || {},
          created_by: r.rev_created_by !== null ? Number(r.rev_created_by) : null,
          supersedes: r.supersedes !== null ? Number(r.supersedes) : null,
        },
        r.latest_decision
          ? {
              decision: r.latest_decision,
              decided_by: r.latest_decided_by !== null ? Number(r.latest_decided_by) : null,
            }
          : null,
        {
          id: Number(r.ann_id),
          origin: r.origin,
          pass_id: Number(r.pass_id),
          created_by: r.ann_created_by !== null ? Number(r.ann_created_by) : null,
        }
      )
    );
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

  const latestSignRes = await c.query(
    `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
    [matchId, clubId]
  );
  const alreadySigned = latestSignRes.rows[0]?.action === "sign";

  const canSign = !alreadySigned && Object.values(checklist.blocking).every(Boolean);
  return { checklist, canSign };
}

export async function getQaSignoff(clubId: ClubId, matchId: number): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!matchId) {
      return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
    }

    const matchCheck = await c.query("SELECT id FROM tg_match WHERE id = $1 AND club_id = $2", [matchId, clubId]);
    if (matchCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const { checklist, canSign } = await computeSignoffState(c, clubId, matchId);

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
  runId?: number,
  matchId?: number
): Promise<QaResult> {
  return withTenant(pool, clubId, async (c) => {
    if (!runId && !matchId) {
      return { status: 400, error: "run_id_required", error_ar: "معرف التشغيل أو المباراة مطلوب" };
    }

    const res = runId
      ? await c.query(
          `SELECT * FROM analysis_run WHERE id = $1 AND club_id = $2`,
          [runId, clubId]
        )
      : await c.query(
          `SELECT * FROM analysis_run WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
          [matchId, clubId]
        );

    if (res.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "تشغيل التحليل غير موجود" };
    }

    return { status: 200, data: { run: res.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "run", snapshot_id?, match_id? }
 * Computes and persists the structured dashboard JSON (`mz-dashboard-match-v1.0`)
 * from a frozen event_snapshot inside withTenant().
 * Allowed roles: qa_lead, analyst, admin.
 */
export async function postQaRun(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { snapshot_id?: number; match_id?: number }
): Promise<QaResult> {
  if (!["qa_lead", "analyst", "admin"].includes(userRole)) {
    return { status: 403, error: "forbidden", error_ar: "تشغيل التحليل متاح لقائد الجودة والمحلل والمدير فقط" };
  }

  const snapshotId = body.snapshot_id ? Number(body.snapshot_id) : 0;
  const matchId = body.match_id ? Number(body.match_id) : 0;
  if (!snapshotId && !matchId) {
    return { status: 400, error: "invalid_request", error_ar: "معرف اللقطة أو المباراة مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const snapRes = snapshotId
      ? await c.query(
          `SELECT * FROM event_snapshot WHERE id = $1 AND club_id = $2`,
          [snapshotId, clubId]
        )
      : await c.query(
          `SELECT * FROM event_snapshot WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
          [matchId, clubId]
        );

    if (snapRes.rows.length === 0) {
      return { status: 404, error: "snapshot_not_found", error_ar: "لا توجد لقطة مجمدة لهذه المباراة" };
    }
    const snap = snapRes.rows[0];
    const targetMatchId = Number(snap.match_id);

    const matchRes = await c.query(
      `SELECT m.id, m.code, m.match_date, m.competition, m.venue,
              ht.name AS home_team, at.name AS away_team
         FROM tg_match m
         LEFT JOIN tg_team ht ON ht.id = m.home_team_id AND ht.club_id = m.club_id
         LEFT JOIN tg_team at ON at.id = m.away_team_id AND at.club_id = m.club_id
        WHERE m.id = $1 AND m.club_id = $2`,
      [targetMatchId, clubId]
    );
    const mRow = matchRes.rows[0] || { id: targetMatchId };

    const revIds: number[] = Array.isArray(snap.revision_ids)
      ? snap.revision_ids.map(Number)
      : [];
    const revsRes =
      revIds.length > 0
        ? await c.query(
            `SELECT id, annotation_id, term_code, side, period, video_ms, video_end_ms,
                    period_ms, qualifiers, participants, context, x, y, end_x, end_y
               FROM annotation_revision
              WHERE club_id = $1 AND id = ANY($2::bigint[])
              ORDER BY period ASC, video_ms ASC, id ASC`,
            [clubId, revIds]
          )
        : { rows: [] };

    const lineupRes = await c.query(
      `SELECT l.player_key, l.shirt, l.label, l.position_code, l.side
         FROM tg_lineup l
         JOIN (
           SELECT side, MAX(version) AS max_ver
             FROM tg_lineup
            WHERE match_id = $1 AND club_id = $2
            GROUP BY side
         ) lv ON lv.side = l.side AND lv.max_ver = l.version
        WHERE l.match_id = $1 AND l.club_id = $2`,
      [targetMatchId, clubId]
    );

    const covRes = await c.query(
      `SELECT cov.side, cov.period, cov.term_codes
         FROM tg_coverage cov
         JOIN tagging_pass tp ON tp.id = cov.pass_id AND tp.club_id = cov.club_id
        WHERE tp.match_id = $1 AND cov.club_id = $2`,
      [targetMatchId, clubId]
    );

    const dashboard = computeMatchMetrics(revsRes.rows, {
      match_id: targetMatchId,
      match_code: mRow.code ?? null,
      match_date: mRow.match_date ? String(mRow.match_date).slice(0, 10) : null,
      competition: mRow.competition ?? null,
      venue: mRow.venue ?? null,
      home_team: mRow.home_team ?? null,
      away_team: mRow.away_team ?? null,
      snapshot_id: Number(snap.id),
      content_sha256: snap.content_sha256 ?? null,
      lineup: lineupRes.rows,
      coverage: covRes.rows,
    });

    const ins = await c.query(
      `INSERT INTO analysis_run (club_id, match_id, snapshot_id, engine_version, status, results)
       VALUES ($1, $2, $3, $4, 'done', $5::jsonb)
       RETURNING *`,
      [clubId, targetMatchId, snap.id, ENGINE_VERSION, JSON.stringify(dashboard)]
    );

    await writeQaAudit(c, userId, clubId, "ANALYSIS_RUN", "analysis_run", String(ins.rows[0].id), {
      match_id: targetMatchId,
      snapshot_id: Number(snap.id),
      engine_version: ENGINE_VERSION,
      canonical_events: revsRes.rows.length,
    });

    return { status: 200, data: { run: ins.rows[0] } };
  });
}

async function writeQaAudit(
  c: PoolClient,
  userId: number,
  clubId: ClubId,
  action: string,
  entity: string,
  entityId: string,
  payload: Record<string, unknown> = {}
) {
  await c.query(
    `INSERT INTO audit_log (club_id, user_id, action, entity, entity_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [clubId, userId, action, entity, entityId, JSON.stringify(payload)]
  );
}

/**
 * checkContent (Pack §2.3 / "Corrections"):
 * Validates corrected annotation content against video duration, media_exclusion,
 * lineup & pitch presence, and taxonomy-fields.json required fields / allowed values.
 * Returns a list of problems; non-empty -> 422 invalid_content.
 */
export async function checkContent(
  c: PoolClient,
  clubId: ClubId,
  matchId: number,
  content: {
    term_code: string;
    side: "own" | "opp";
    video_ms: number;
    video_end_ms?: number | null;
    player_key?: string;
    shirt?: number;
    qualifiers?: Record<string, any>;
    participants?: Record<string, any>;
    media_asset_id?: number | null;
  }
): Promise<Array<{ code: string; message: string; message_ar: string }>> {
  const problems: Array<{ code: string; message: string; message_ar: string }> = [];

  if (!["own", "opp"].includes(content.side)) {
    problems.push({ code: "invalid_side", message: "side must be own or opp", message_ar: "الجانب يجب أن يكون own أو opp" });
  }
  if (!Number.isFinite(content.video_ms) || content.video_ms < 0) {
    problems.push({ code: "invalid_video_ms", message: "video_ms must be >= 0", message_ar: "وقت الفيديو غير صالح" });
    return problems;
  }
  if (content.video_end_ms !== undefined && content.video_end_ms !== null) {
    if (!Number.isFinite(content.video_end_ms) || content.video_end_ms < content.video_ms) {
      problems.push({ code: "invalid_video_end_ms", message: "video_end_ms must be >= video_ms", message_ar: "وقت نهاية المقطع غير صالح" });
    }
  }

  // 1. Capture after video end (use pass/revision's own media_asset_id when available)
  const mediaRes = content.media_asset_id
    ? await c.query(
        `SELECT duration_ms FROM media_asset
          WHERE id = $1 AND club_id = $2 AND duration_ms IS NOT NULL`,
        [content.media_asset_id, clubId]
      )
    : await c.query(
        `SELECT duration_ms FROM media_asset
          WHERE match_id = $1 AND club_id = $2 AND kind IN ('original', 'proxy') AND duration_ms IS NOT NULL
          ORDER BY id ASC LIMIT 1`,
        [matchId, clubId]
      );
  if (mediaRes.rows.length > 0) {
    const dur = Number(mediaRes.rows[0].duration_ms);
    if (content.video_ms > dur || (content.video_end_ms != null && content.video_end_ms > dur)) {
      problems.push({
        code: "capture_after_video_end",
        message: "Capture time exceeds video duration",
        message_ar: "وقت الالتقاط بعد نهاية الفيديو",
      });
    }
  }

  // 2. Inside exclusion (latest sync_set only)
  const exclRes = await c.query(
    `SELECT 1 FROM media_exclusion me
      WHERE me.sync_set_id = (
              SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1
            )
        AND me.club_id = $2
        AND $3 >= me.start_video_ms AND $3 <= me.end_video_ms
      LIMIT 1`,
    [matchId, clubId, content.video_ms]
  );
  if (exclRes.rows.length > 0) {
    problems.push({
      code: "inside_exclusion",
      message: "Capture time falls inside a media exclusion",
      message_ar: "وقت الالتقاط يقع ضمن استبعاد أو إعادة عرض",
    });
  }

  // 3. Player in lineup & on pitch (if player_key / shirt / participants.actor specified)
  const actorFromParticipants = content.participants?.actor ? String(content.participants.actor) : undefined;
  if (content.player_key && actorFromParticipants && String(content.player_key) !== actorFromParticipants) {
    problems.push({
      code: "actor_mismatch",
      message: "player_key disagrees with participants.actor",
      message_ar: "معرف اللاعب لا يطابق المنفذ في المشاركين",
    });
  }
  const playerKey = actorFromParticipants || content.player_key;
  const shirt = content.shirt;
  if (playerKey || shirt !== undefined) {
    let lq = `SELECT * FROM tg_lineup
               WHERE match_id = $1 AND side = $2 AND club_id = $3
                 AND version = (SELECT COALESCE(MAX(version), 0) FROM tg_lineup WHERE match_id = $1 AND side = $2 AND club_id = $3)`;
    const lp: any[] = [matchId, content.side, clubId];
    if (playerKey && shirt !== undefined) {
      lq += ` AND (player_key = $4 OR shirt = $5)`;
      lp.push(playerKey, shirt);
    } else if (playerKey) {
      lq += ` AND player_key = $4`;
      lp.push(playerKey);
    } else {
      lq += ` AND shirt = $4`;
      lp.push(shirt);
    }
    const lRes = await c.query(lq, lp);
    if (lRes.rows.length === 0) {
      problems.push({
        code: "player_not_in_lineup",
        message: "Player is not in the match lineup",
        message_ar: "اللاعب غير مسجل في تشكيلة الفريق",
      });
    } else {
      const pRow = lRes.rows[0];
      let onPitch = pRow.starter === true;
      const tlRes = await c.query(
        `SELECT * FROM tg_timeline
          WHERE match_id = $1 AND club_id = $2
            AND withdrawn = false
            AND id NOT IN (
              SELECT COALESCE((data->>'withdrawn_id')::bigint, 0)
                FROM tg_timeline
               WHERE match_id = $1 AND club_id = $2 AND withdrawn = true
            )
            AND COALESCE((data->>'video_ms')::bigint, 0) <= $3
          ORDER BY period ASC, period_ms ASC, id ASC`,
        [matchId, clubId, content.video_ms]
      );
      for (const ev of tlRes.rows) {
        const evData = typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data || {};
        if (ev.event_code === "substitution") {
          const offK = String(evData.player_off || evData.off || "");
          const onK = String(evData.player_on || evData.on || "");
          if (offK === pRow.player_key || offK === String(pRow.shirt)) onPitch = false;
          if (onK === pRow.player_key || onK === String(pRow.shirt)) onPitch = true;
        } else if (ev.event_code === "red_card" || ev.event_code === "second_yellow") {
          const carded = String(evData.player || evData.player_key || evData.shirt || "");
          if (carded === pRow.player_key || carded === String(pRow.shirt)) onPitch = false;
        }
      }
      if (!onPitch) {
        problems.push({
          code: "player_not_on_pitch",
          message: "Player is not on the pitch at this timestamp",
          message_ar: "اللاعب ليس في الملعب في هذه اللحظة",
        });
      }
    }
  }

  // 4. Taxonomy required fields & allowed values
  const taxData = getTaxonomyFieldsData();
  const termSpec = taxData.terms?.[content.term_code];
  if (!termSpec) {
    problems.push({
      code: "invalid_term_code",
      message: `Unknown term_code '${content.term_code}'`,
      message_ar: `المصطلح '${content.term_code}' غير معرف`,
    });
  } else {
    const q = content.qualifiers || {};
    const p = content.participants || {};
    for (const reqField of termSpec.required || []) {
      let val: unknown;
      if (reqField.startsWith("participant:")) {
        const roleName = reqField.slice("participant:".length);
        val = p[roleName] !== undefined ? p[roleName] : p[reqField];
      } else {
        val = q[reqField] !== undefined ? q[reqField] : p[reqField];
      }
      if (val === undefined || val === null || val === "") {
        problems.push({
          code: "missing_required_field",
          message: `Missing required field '${reqField}' for '${content.term_code}'`,
          message_ar: `الحقل المطلوب '${reqField}' مفقود للمصطلح '${content.term_code}'`,
        });
      }
    }
    const allowedMap = termSpec.allowed_values || {};
    const valueSets = taxData.value_sets || {};
    for (const [fieldName, val] of Object.entries(q)) {
      if (val === undefined || val === null) continue;
      const allowedList =
        allowedMap[fieldName] ??
        valueSets[`${content.term_code}.${fieldName}`] ??
        valueSets[fieldName];
      if (Array.isArray(allowedList) && !allowedList.includes(val)) {
        problems.push({
          code: "invalid_field_value",
          message: `Invalid value '${val}' for field '${fieldName}'`,
          message_ar: `قيمة غير صالحة '${val}' للحقل '${fieldName}'`,
        });
      }
    }
  }

  return problems;
}

const DECIDE_VALUES = new Set(["accept", "reject", "uncertain", "escalate"]);

/**
 * Shared gate for decide & correct (Pack "Review rules (server-side)"):
 * - Locks annotation FOR UPDATE
 * - Cross-tenant -> 404
 * - Human-origin only -> 400 human_only
 * - Self-review (revision or annotation authored by caller) -> 403 self_review
 * - Blind-pass holder on match -> 403 blind_reviewer_forbidden
 * - Stale revision (revision_id != latest rev id) -> 409 stale_revision
 */
async function loadAndCheckReviewTarget(
  c: PoolClient,
  clubId: ClubId,
  userId: number,
  revisionId: number
) {
  const revRes = await c.query(
    `SELECT ar.* FROM annotation_revision ar
      WHERE ar.id = $1 AND ar.club_id = $2`,
    [revisionId, clubId]
  );
  if (revRes.rows.length === 0) {
    return { error: { status: 404, error: "not_found", error_ar: "المراجعة غير موجودة" } };
  }
  const rev = revRes.rows[0];

  // Lock match row BEFORE annotation row so decide/correct serialize cleanly with sign/freeze
  await c.query(
    `SELECT id FROM tg_match WHERE id = (SELECT match_id FROM annotation WHERE id = $1 AND club_id = $2) AND club_id = $2 FOR UPDATE`,
    [rev.annotation_id, clubId]
  );

  const annRes = await c.query(
    `SELECT * FROM annotation WHERE id = $1 AND club_id = $2 FOR UPDATE`,
    [rev.annotation_id, clubId]
  );
  if (annRes.rows.length === 0) {
    return { error: { status: 404, error: "not_found", error_ar: "الوسم غير موجود" } };
  }
  const ann = annRes.rows[0];

  if (ann.origin !== "human") {
    return {
      error: {
        status: 400,
        error: "human_only",
        error_ar: "مراجعة الجودة متاحة للوسوم البشرية فقط",
      },
    };
  }

  if (rev.created_by === userId || ann.created_by === userId) {
    return {
      error: {
        status: 403,
        error: "self_review",
        error_ar: "لا يمكن للمراجع مراجعة وسم أو نسخة قام بإنشائها",
      },
    };
  }

  const blindRes = await c.query(
    `SELECT id FROM tagging_pass
      WHERE match_id = $1 AND user_id = $2 AND club_id = $3 AND purpose = 'blind_second'
      LIMIT 1`,
    [ann.match_id, userId, clubId]
  );
  if (blindRes.rows.length > 0) {
    return {
      error: {
        status: 403,
        error: "blind_reviewer_forbidden",
        error_ar: "لا يمكن لحامل الوسم الأعمى مراجعة هذه المباراة",
      },
    };
  }

  const latestRes = await c.query(
    `SELECT id FROM annotation_revision
      WHERE annotation_id = $1 AND club_id = $2
      ORDER BY rev DESC LIMIT 1`,
    [ann.id, clubId]
  );
  if (latestRes.rows[0]?.id !== rev.id) {
    return {
      error: {
        status: 409,
        error: "stale_revision",
        error_ar: "هذه النسخة قديمة وتم تجاوزها بنسخة أحدث",
      },
    };
  }

  // Lock match row and block outcome-changing QA writes (decide / correct) once signed
  await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [ann.match_id, clubId]);
  const signRes = await c.query(
    `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
    [ann.match_id, clubId]
  );
  if (signRes.rows[0]?.action === "sign") {
    return {
      error: {
        status: 409,
        error: "match_signed",
        error_ar: "المباراة موقعة ومغلقة",
      },
    };
  }

  return { ann, rev };
}

/**
 * POST /api/qa { op: "decide", ... } (Pack §4.2, Table 4.2)
 * Allowed roles: annotator, qa_lead, analyst.
 */
export async function postQaDecide(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    revision_id: number;
    decision: string;
    reason_code?: string;
    question?: string;
  }
): Promise<QaResult> {
  if (!["annotator", "qa_lead", "analyst"].includes(userRole)) {
    return { status: 403, error: "forbidden", error_ar: "غير مصرح لهذه الصلاحية" };
  }
  if (!body.revision_id || !body.decision || !DECIDE_VALUES.has(body.decision)) {
    return {
      status: 400,
      error: "invalid_request",
      error_ar: "معرف النسخة وقرار المراجعة (accept/reject/uncertain/escalate) مطلوبان",
    };
  }
  if ((body.decision === "uncertain" || body.decision === "escalate") && (!body.question || !String(body.question).trim())) {
    return {
      status: 400,
      error: "question_required",
      error_ar: "السؤال مطلوب عند اختيار غير متأكد أو تصعيد",
    };
  }
  if (body.reason_code !== undefined && body.reason_code !== null) {
    const rc = String(body.reason_code).trim();
    if (!rc || rc.length > 64) {
      return {
        status: 400,
        error: "invalid_reason_code",
        error_ar: "رمز السبب غير صالح",
      };
    }
  }

  return withTenant(pool, clubId, async (c) => {
    const check = await loadAndCheckReviewTarget(c, clubId, userId, Number(body.revision_id));
    if (check.error) return check.error;
    const { ann, rev } = check;

    const decRes = await c.query(
      `INSERT INTO qa_decision
         (club_id, annotation_id, revision_id, decision, reason_code, question, bulk, saw_model_output, decided_by)
       VALUES ($1, $2, $3, $4, $5, $6, false, false, $7)
       RETURNING *`,
      [clubId, ann.id, rev.id, body.decision, body.reason_code || null, body.question || null, userId]
    );

    let adjudication = null;
    if (body.decision === "uncertain" || body.decision === "escalate") {
      const openAdj = await c.query(
        `SELECT * FROM adjudication
          WHERE match_id = $1 AND club_id = $2 AND status = 'open' AND $3 = ANY(annotation_ids)
          ORDER BY id DESC LIMIT 1`,
        [ann.match_id, clubId, ann.id]
      );
      if (openAdj.rows.length > 0) {
        adjudication = openAdj.rows[0];
      } else {
        const adjIns = await c.query(
          `INSERT INTO adjudication (club_id, match_id, annotation_ids, question, status)
           VALUES ($1, $2, ARRAY[$3::int], $4, 'open')
           RETURNING *`,
          [clubId, ann.match_id, ann.id, body.question || body.reason_code || `QA ${body.decision}`]
        );
        adjudication = adjIns.rows[0];
      }
    }

    await writeQaAudit(c, userId, clubId, "QA_DECIDE", "qa_decision", String(decRes.rows[0].id), {
      annotation_id: ann.id,
      revision_id: rev.id,
      decision: body.decision,
    });

    return {
      status: 200,
      data: {
        decision: decRes.rows[0],
        adjudication,
      },
    };
  });
}

/**
 * POST /api/qa { op: "correct", ... } (Pack §4.2, Table 4.2, "Corrections")
 * Allowed roles: annotator, qa_lead, analyst.
 */
export async function postQaCorrect(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    revision_id: number;
    reason: string;
    reason_code?: string;
    term_code?: string;
    side?: "own" | "opp";
    video_ms?: number;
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
): Promise<QaResult> {
  if (!["annotator", "qa_lead", "analyst"].includes(userRole)) {
    return { status: 403, error: "forbidden", error_ar: "غير مصرح لهذه الصلاحية" };
  }
  if (!body.revision_id) {
    return { status: 400, error: "invalid_request", error_ar: "معرف النسخة مطلوب" };
  }
  if (!body.reason || !String(body.reason).trim()) {
    return { status: 400, error: "reason_required", error_ar: "سبب التصحيح مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const check = await loadAndCheckReviewTarget(c, clubId, userId, Number(body.revision_id));
    if (check.error) return check.error;
    const { ann, rev } = check;

    if (body.term_code !== undefined && body.term_code !== rev.term_code) {
      return {
        status: 400,
        error: "term_code_immutable",
        error_ar: "لا يمكن تغيير نوع المصطلح أثناء التصحيح",
      };
    }

    const nextSide = (body.side ?? rev.side) as "own" | "opp";
    const nextVideoMs = body.video_ms !== undefined ? Number(body.video_ms) : Number(rev.video_ms);
    const nextVideoEndMs = body.video_end_ms !== undefined ? Number(body.video_end_ms) : (rev.video_end_ms !== null ? Number(rev.video_end_ms) : null);
    const nextQualifiers = body.qualifiers !== undefined ? body.qualifiers : (rev.qualifiers || {});
    const nextParticipants = body.participants !== undefined ? body.participants : (rev.participants || {});
    const nextLinks = body.links !== undefined ? body.links : (rev.links || []);
    const nextContext = body.context !== undefined ? body.context : (rev.context || {});
    const nextLocationState = body.location_state ?? rev.location_state ?? "entered";
    const nextX = body.x !== undefined ? body.x : rev.x;
    const nextY = body.y !== undefined ? body.y : rev.y;
    const nextEndX = body.end_x !== undefined ? body.end_x : rev.end_x;
    const nextEndY = body.end_y !== undefined ? body.end_y : rev.end_y;
    const nextNote = body.note !== undefined ? body.note : rev.note;

    const problems = await checkContent(c, clubId, ann.match_id, {
      term_code: rev.term_code,
      side: nextSide,
      video_ms: nextVideoMs,
      video_end_ms: nextVideoEndMs,
      player_key: body.player_key,
      shirt: body.shirt,
      qualifiers: nextQualifiers,
      participants: nextParticipants,
      media_asset_id: rev.media_asset_id,
    });
    if (problems.length > 0) {
      return {
        status: 422,
        error: "invalid_content",
        error_ar: "محتوى التصحيح غير صالح",
        problems,
      };
    }

    const anchorsRes = await c.query(
      `SELECT sa.period, sa.kind, sa.video_ms, sa.period_ms
         FROM sync_anchor sa
        WHERE sa.sync_set_id = (
                SELECT id FROM sync_set WHERE match_id = $1 AND club_id = $2 ORDER BY version DESC LIMIT 1
              )
          AND sa.club_id = $2
        ORDER BY sa.video_ms ASC, sa.period ASC`,
      [ann.match_id, clubId]
    );
    const derivedPeriodMs = derive(nextVideoMs, anchorsRes.rows);
    let derivedPeriod: number | null = rev.period !== null ? Number(rev.period) : null;
    if (derivedPeriodMs !== null && anchorsRes.rows.length > 0) {
      let activeAnchor: any = null;
      for (const a of anchorsRes.rows) {
        if (Number(a.video_ms) <= nextVideoMs) {
          activeAnchor = a;
        }
      }
      if (activeAnchor) {
        derivedPeriod = Number(activeAnchor.period);
      }
    }
    if (
      rev.period !== null &&
      rev.period !== undefined &&
      derivedPeriod !== null &&
      derivedPeriod !== Number(rev.period)
    ) {
      return {
        status: 400,
        error: "cross_period_correction",
        error_ar: "لا يمكن نقل الحدث إلى شوط آخر أثناء التصحيح",
      };
    }

    const newRevRes = await c.query(
      `INSERT INTO annotation_revision
         (club_id, annotation_id, rev, state, taxonomy_version_id, tag_template_version_id,
          media_asset_id, sync_set_id, video_ms, video_end_ms, period, period_ms,
          x, y, end_x, end_y, location_state, term_code, side,
          qualifiers, participants, links, context, note, reason, created_by, supersedes)
       VALUES ($1, $2, $3, 'active', $4, $5, $6, $7, $8, $9, $10, $11,
               $12, $13, $14, $15, $16, $17, $18,
               $19, $20, $21, $22, $23, $24, $25, $26)
       RETURNING *`,
      [
        clubId,
        ann.id,
        Number(rev.rev) + 1,
        rev.taxonomy_version_id,
        rev.tag_template_version_id,
        rev.media_asset_id,
        rev.sync_set_id,
        nextVideoMs,
        nextVideoEndMs,
        rev.period,
        derivedPeriodMs,
        nextX,
        nextY,
        nextEndX,
        nextEndY,
        nextLocationState,
        rev.term_code,
        nextSide,
        JSON.stringify(nextQualifiers),
        JSON.stringify(nextParticipants),
        JSON.stringify(nextLinks),
        JSON.stringify(nextContext),
        nextNote,
        body.reason,
        userId,
        rev.id,
      ]
    );
    const newRev = newRevRes.rows[0];

    const decRes = await c.query(
      `INSERT INTO qa_decision
         (club_id, annotation_id, revision_id, decision, corrected_revision_id, reason_code, bulk, saw_model_output, decided_by)
       VALUES ($1, $2, $3, 'correct', $4, $5, false, false, $6)
       RETURNING *`,
      [clubId, ann.id, rev.id, newRev.id, body.reason_code || null, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_CORRECT", "annotation_revision", String(newRev.id), {
      annotation_id: ann.id,
      previous_revision_id: rev.id,
      corrected_revision_id: newRev.id,
      reason: body.reason,
    });

    return {
      status: 200,
      data: {
        revision: {
          ...newRev,
          video_ms: Number(newRev.video_ms),
          period_ms: newRev.period_ms !== null ? Number(newRev.period_ms) : null,
        },
        decision: decRes.rows[0],
      },
    };
  });
}

/**
 * POST /api/qa { op: "rule", adjudication_id, ruling, make_rule? }
 * Allowed role: qa_lead only (Pack Table 4.2, "State machines": open -> resolved in place).
 */
export async function postQaRule(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    adjudication_id: number;
    ruling: string;
    make_rule?: boolean;
  }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "الفصل في النزاعات متاح لقائد الجودة فقط" };
  }
  if (!body.adjudication_id || !body.ruling || !String(body.ruling).trim()) {
    return { status: 400, error: "invalid_request", error_ar: "معرف النزاع ونص القرار مطلوبان" };
  }

  return withTenant(pool, clubId, async (c) => {
    const adjRes = await c.query(
      `SELECT * FROM adjudication WHERE id = $1 AND club_id = $2 FOR UPDATE`,
      [Number(body.adjudication_id), clubId]
    );
    if (adjRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "النزاع غير موجود" };
    }
    if (adjRes.rows[0].status !== "open") {
      return { status: 409, error: "already_resolved", error_ar: "تم الفصل في هذا النزاع بالفعل" };
    }

    const upd = await c.query(
      `UPDATE adjudication
          SET status = 'resolved',
              ruling = $1,
              make_rule = $2,
              ruled_by = $3,
              ruled_at = NOW()
        WHERE id = $4 AND club_id = $5
        RETURNING *`,
      [String(body.ruling).trim(), Boolean(body.make_rule), userId, Number(body.adjudication_id), clubId]
    );

    await writeQaAudit(c, userId, clubId, "QA_RULE", "adjudication", String(upd.rows[0].id), {
      ruling: upd.rows[0].ruling,
      make_rule: upd.rows[0].make_rule,
    });

    return { status: 200, data: { adjudication: upd.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "tolerance_set", time_ms, dist_m }
 * Allowed role: qa_lead only (Pack Table 4.2; append-only, latest wins).
 */
export async function postQaToleranceSet(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    time_ms: number;
    dist_m: number;
  }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "تعديل حدود التسامح متاح لقائد الجودة فقط" };
  }
  const timeMs = Number(body.time_ms);
  const distM = Number(body.dist_m);
  if (!Number.isFinite(timeMs) || timeMs <= 0 || !Number.isInteger(timeMs) || !Number.isFinite(distM) || distM <= 0) {
    return {
      status: 400,
      error: "invalid_bounds",
      error_ar: "قيم التسامح غير صالحة (يجب أن يكون time_ms عدداً صحيحاً > 0 و dist_m > 0)",
    };
  }

  return withTenant(pool, clubId, async (c) => {
    const ins = await c.query(
      `INSERT INTO qa_tolerance (club_id, time_ms, dist_m, created_by)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [clubId, timeMs, distM, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_TOLERANCE_SET", "qa_tolerance", String(ins.rows[0].id), {
      time_ms: timeMs,
      dist_m: distM,
    });

    return { status: 200, data: { tolerance: ins.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "counting_assign", match_id, side, period, term_code, pass_id }
 * Allowed role: qa_lead only (Pack Table 4.2). Append-only; latest row per cell wins.
 */
export async function postQaCountingAssign(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    match_id: number;
    side: "own" | "opp";
    period: number;
    term_code: string;
    pass_id: number;
  }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "تعيين الوسم المعتمد متاح لقائد الجودة فقط" };
  }
  const matchId = Number(body.match_id);
  const period = Number(body.period);
  const passId = Number(body.pass_id);
  const side = body.side;
  const termCode = body.term_code ? String(body.term_code).trim() : "";

  if (!matchId || !["own", "opp"].includes(side) || !Number.isInteger(period) || period < 1 || !termCode || !passId) {
    return { status: 400, error: "invalid_request", error_ar: "بيانات تعيين الوسم المعتمد غير مكتملة" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mRes = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [matchId, clubId]);
    if (mRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const signRes = await c.query(
      `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
      [matchId, clubId]
    );
    if (signRes.rows[0]?.action === "sign") {
      return { status: 409, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }

    const pRes = await c.query(`SELECT id, match_id, status FROM tagging_pass WHERE id = $1 AND club_id = $2`, [passId, clubId]);
    if (pRes.rows.length === 0) {
      return { status: 404, error: "pass_not_found", error_ar: "الوسم غير موجود" };
    }
    if (Number(pRes.rows[0].match_id) !== matchId) {
      return { status: 400, error: "pass_wrong_match", error_ar: "الوسم لا ينتمي إلى هذه المباراة" };
    }
    if (pRes.rows[0].status !== "submitted") {
      return { status: 400, error: "pass_not_submitted", error_ar: "يجب إرسال الوسم قبل اعتماده" };
    }

    const covRes = await c.query(
      `SELECT 1 FROM tg_coverage
        WHERE pass_id = $1 AND club_id = $2 AND side = $3 AND period = $4 AND $5 = ANY(term_codes)
        LIMIT 1`,
      [passId, clubId, side, period, termCode]
    );
    if (covRes.rows.length === 0) {
      return { status: 400, error: "coverage_missing", error_ar: "الوسم لم يعلن تغطيته لهذه الخلية" };
    }

    const ins = await c.query(
      `INSERT INTO counting_assignment (club_id, match_id, side, period, term_code, pass_id, assigned_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [clubId, matchId, side, period, termCode, passId, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_COUNTING_ASSIGN", "counting_assignment", String(ins.rows[0].id), {
      match_id: matchId,
      side,
      period,
      term_code: termCode,
      pass_id: passId,
    });

    return { status: 200, data: { assignment: ins.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "agreement", match_id, pass_a_id, pass_b_id }
 * Allowed role: qa_lead only (Pack Table 4.2). Human-vs-human only (no AI in this build).
 */
export async function postQaAgreement(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: {
    match_id: number;
    pass_a_id: number;
    pass_b_id: number;
    model_run_id?: number;
  }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "حساب التوافق متاح لقائد الجودة فقط" };
  }
  if (body.model_run_id !== undefined && body.model_run_id !== null) {
    return { status: 400, error: "human_vs_human_only", error_ar: "المقارنة متاحة بين وسمين بشريين فقط في هذه المرحلة" };
  }
  const matchId = Number(body.match_id);
  const passAId = Number(body.pass_a_id);
  const passBId = Number(body.pass_b_id);
  if (!matchId || !passAId || !passBId || passAId === passBId) {
    return { status: 400, error: "invalid_request", error_ar: "معرف المباراة ووسمان مختلفان مطلوبان" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mRes = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [matchId, clubId]);
    if (mRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const signRes = await c.query(
      `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
      [matchId, clubId]
    );
    if (signRes.rows[0]?.action === "sign") {
      return { status: 409, error: "match_signed", error_ar: "المباراة موقعة ومغلقة" };
    }

    const pRes = await c.query(
      `SELECT id, match_id, status FROM tagging_pass WHERE id = ANY($1::int[]) AND club_id = $2`,
      [[passAId, passBId], clubId]
    );
    if (pRes.rows.length < 2) {
      return { status: 404, error: "pass_not_found", error_ar: "أحد الوسمين غير موجود" };
    }
    if (pRes.rows.some((p) => Number(p.match_id) !== matchId)) {
      return { status: 400, error: "pass_wrong_match", error_ar: "أحد الوسمين لا ينتمي إلى هذه المباراة" };
    }

    // Refuse if either pass contains non-human annotations
    const nonHumanRes = await c.query(
      `SELECT 1 FROM annotation WHERE pass_id = ANY($1::int[]) AND club_id = $2 AND origin <> 'human' LIMIT 1`,
      [[passAId, passBId], clubId]
    );
    if (nonHumanRes.rows.length > 0) {
      return { status: 400, error: "human_vs_human_only", error_ar: "المقارنة متاحة بين وسمين بشريين فقط" };
    }

    const tolRes = await c.query(
      `SELECT time_ms, dist_m FROM qa_tolerance WHERE club_id = $1 ORDER BY id DESC LIMIT 1`,
      [clubId]
    );
    const tolerance = tolRes.rows[0]
      ? { time_ms: Number(tolRes.rows[0].time_ms), dist_m: Number(tolRes.rows[0].dist_m) }
      : { time_ms: 1500, dist_m: 3.0 };

    const loadPassEvents = async (passId: number): Promise<AgreementEvent[]> => {
      const evRes = await c.query(
        `SELECT a.id AS annotation_id, ar.id AS revision_id,
                COALESCE(tt.kind, 'event') AS kind,
                ar.term_code, ar.side, ar.video_ms, ar.x, ar.y,
                ar.qualifiers->>'outcome' AS outcome
           FROM annotation a
           JOIN LATERAL (
             SELECT * FROM annotation_revision r
              WHERE r.annotation_id = a.id AND r.club_id = $2
              ORDER BY r.rev DESC LIMIT 1
           ) ar ON TRUE
           LEFT JOIN taxonomy_term tt ON tt.code = ar.term_code
          WHERE a.pass_id = $1 AND a.club_id = $2 AND ar.state = 'active'
          ORDER BY ar.video_ms ASC, a.id ASC`,
        [passId, clubId]
      );
      return evRes.rows.map((r) => ({
        annotation_id: Number(r.annotation_id),
        revision_id: Number(r.revision_id),
        kind: r.kind,
        term_code: r.term_code,
        side: r.side,
        video_ms: Number(r.video_ms),
        x: r.x !== null ? Number(r.x) : null,
        y: r.y !== null ? Number(r.y) : null,
        outcome: r.outcome ?? null,
      }));
    };

    const eventsA = await loadPassEvents(passAId);
    const eventsB = await loadPassEvents(passBId);
    const results = matchPasses(eventsA, eventsB, tolerance);

    const ins = await c.query(
      `INSERT INTO agreement_run
         (club_id, match_id, pass_a_id, pass_b_id, model_run_id, matcher_version, tolerances, results, run_by)
       VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8)
       RETURNING *`,
      [clubId, matchId, passAId, passBId, MATCHER_VERSION, JSON.stringify(tolerance), JSON.stringify(results), userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_AGREEMENT", "agreement_run", String(ins.rows[0].id), {
      match_id: matchId,
      pass_a_id: passAId,
      pass_b_id: passBId,
      matcher_version: MATCHER_VERSION,
      kappa: results.outcome_agreement.kappa,
    });

    return { status: 200, data: { agreement_run: ins.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "sign", match_id, scope?, reason? }
 * Allowed role: qa_lead only (Pack Table 4.2).
 */
export async function postQaSign(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { match_id: number; scope?: string; reason?: string }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "التوقيع النهائي متاح لقائد الجودة فقط" };
  }
  const matchId = Number(body.match_id);
  if (!matchId) {
    return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mRes = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [matchId, clubId]);
    if (mRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const latestSignRes = await c.query(
      `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
      [matchId, clubId]
    );
    if (latestSignRes.rows[0]?.action === "sign") {
      return { status: 409, error: "already_signed", error_ar: "المباراة موقعة بالفعل" };
    }

    const { checklist, canSign } = await computeSignoffState(c, clubId, matchId);
    if (!canSign) {
      const failing = Object.entries(checklist.blocking)
        .filter(([, ok]) => !ok)
        .map(([code]) => ({ code, message: `${code} is not satisfied`, message_ar: `شرط ${code} غير مستوفى` }));
      return {
        status: 409,
        error: "signoff_blocked",
        error_ar: "تعذر التوقيع لعدم استيفاء شروط الاعتماد",
        problems: failing,
      };
    }

    const scope = body.scope ? String(body.scope) : "all";
    const reason = body.reason ? String(body.reason).trim() : null;

    const signIns = await c.query(
      `INSERT INTO match_signoff (club_id, match_id, action, scope, reason, signed_by)
       VALUES ($1, $2, 'sign', $3, $4, $5)
       RETURNING *`,
      [clubId, matchId, scope, reason, userId]
    );

    await c.query(
      `INSERT INTO tg_match_status (club_id, match_id, status, changed_by)
       VALUES ($1, $2, 'signed', $3)`,
      [clubId, matchId, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_SIGN", "match_signoff", String(signIns.rows[0].id), {
      match_id: matchId,
      scope,
    });

    return { status: 200, data: { signoff: signIns.rows[0], checklist } };
  });
}

/**
 * POST /api/qa { op: "reopen", match_id, reason, scope? }
 * Allowed role: qa_lead only (Pack Table 4.2).
 */
export async function postQaReopen(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { match_id: number; reason: string; scope?: string }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "إعادة فتح المباراة متاحة لقائد الجودة فقط" };
  }
  const matchId = Number(body.match_id);
  const reason = body.reason ? String(body.reason).trim() : "";
  if (!matchId) {
    return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
  }
  if (!reason) {
    return { status: 400, error: "reason_required", error_ar: "سبب إعادة الفتح مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mRes = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [matchId, clubId]);
    if (mRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const latestSignRes = await c.query(
      `SELECT action FROM match_signoff WHERE match_id = $1 AND club_id = $2 ORDER BY id DESC LIMIT 1`,
      [matchId, clubId]
    );
    if (latestSignRes.rows[0]?.action !== "sign") {
      return { status: 409, error: "not_signed", error_ar: "المباراة ليست موقعة لإعادة فتحها" };
    }

    const scope = body.scope ? String(body.scope) : "all";
    const reopenIns = await c.query(
      `INSERT INTO match_signoff (club_id, match_id, action, scope, reason, signed_by)
       VALUES ($1, $2, 'reopen', $3, $4, $5)
       RETURNING *`,
      [clubId, matchId, scope, reason, userId]
    );

    await c.query(
      `INSERT INTO tg_match_status (club_id, match_id, status, changed_by)
       VALUES ($1, $2, 'reopened', $3)`,
      [clubId, matchId, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_REOPEN", "match_signoff", String(reopenIns.rows[0].id), {
      match_id: matchId,
      reason,
      scope,
    });

    return { status: 200, data: { signoff: reopenIns.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "freeze", match_id }
 * Allowed role: qa_lead only (Pack Table 4.2). Reuses isQaPassed() over latest counting passes.
 */
export async function postQaFreeze(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { match_id: number }
): Promise<QaResult> {
  if (userRole !== "qa_lead") {
    return { status: 403, error: "forbidden", error_ar: "تجميد اللقطة متاح لقائد الجودة فقط" };
  }
  const matchId = Number(body.match_id);
  if (!matchId) {
    return { status: 400, error: "match_id_required", error_ar: "معرف المباراة مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mRes = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2 FOR UPDATE`, [matchId, clubId]);
    if (mRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const { assignedMap, countingPassIds } = await getLatestCountingPassIds(c, clubId, matchId);
    const passedRevisions: Array<{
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
    }> = [];

    if (countingPassIds.length > 0) {
      const revRes = await c.query(
        `SELECT a.id AS ann_id, a.origin, a.pass_id, a.created_by AS ann_created_by,
                ar.id AS rev_id, ar.annotation_id, ar.rev, ar.state, ar.term_code, ar.side,
                ar.video_ms, ar.period, ar.period_ms, ar.qualifiers, ar.participants,
                ar.created_by AS rev_created_by, ar.supersedes,
                ld.decision AS latest_decision, ld.decided_by AS latest_decided_by
           FROM annotation a
           JOIN LATERAL (
             SELECT * FROM annotation_revision r
              WHERE r.annotation_id = a.id AND r.club_id = $2
              ORDER BY r.rev DESC LIMIT 1
           ) ar ON TRUE
           LEFT JOIN LATERAL (
             SELECT d.decision, d.decided_by
               FROM qa_decision d
              WHERE d.revision_id = ar.id AND d.club_id = $2
              ORDER BY d.id DESC LIMIT 1
           ) ld ON TRUE
          WHERE a.pass_id = ANY($1::int[])
            AND a.club_id = $2
            AND ar.state = 'active'
          ORDER BY ar.video_ms ASC, ar.id ASC`,
        [countingPassIds, clubId]
      );

      for (const r of revRes.rows) {
        const cellPeriod = r.period !== null && r.period !== undefined ? Number(r.period) : 1;
        if (assignedMap.get(`${r.side}:${cellPeriod}:${r.term_code}`) !== Number(r.pass_id)) {
          continue;
        }
        const ok = isQaPassed(
          {
            id: Number(r.rev_id),
            annotation_id: Number(r.annotation_id),
            rev: Number(r.rev),
            state: r.state,
            term_code: r.term_code,
            side: r.side,
            video_ms: Number(r.video_ms),
            period: r.period !== null ? Number(r.period) : null,
            period_ms: r.period_ms !== null ? Number(r.period_ms) : null,
            qualifiers: r.qualifiers || {},
            participants: r.participants || {},
            created_by: r.rev_created_by !== null ? Number(r.rev_created_by) : null,
            supersedes: r.supersedes !== null ? Number(r.supersedes) : null,
          },
          r.latest_decision
            ? {
                decision: r.latest_decision,
                decided_by: r.latest_decided_by !== null ? Number(r.latest_decided_by) : null,
              }
            : null,
          {
            id: Number(r.ann_id),
            origin: r.origin,
            pass_id: Number(r.pass_id),
            created_by: r.ann_created_by !== null ? Number(r.ann_created_by) : null,
          }
        );

        if (ok) {
          passedRevisions.push({
            revision_id: Number(r.rev_id),
            annotation_id: Number(r.annotation_id),
            rev: Number(r.rev),
            term_code: r.term_code,
            side: r.side,
            video_ms: Number(r.video_ms),
            period: r.period !== null ? Number(r.period) : null,
            period_ms: r.period_ms !== null ? Number(r.period_ms) : null,
            qualifiers: r.qualifiers || {},
            participants: r.participants || {},
          });
        }
      }
    }

    const rule = "qa_passed_v1";
    const revisionIds = passedRevisions.map((r) => r.revision_id);
    const contentSha256 = canonicalSnapshotDigest({
      match_id: matchId,
      rule,
      revisions: passedRevisions,
    });
    const manifest = {
      match_id: matchId,
      rule,
      revision_count: revisionIds.length,
      counting_pass_ids: countingPassIds,
      revisions: passedRevisions,
    };

    const snapIns = await c.query(
      `INSERT INTO event_snapshot (club_id, match_id, rule, revision_ids, content_sha256, manifest, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [clubId, matchId, rule, revisionIds, contentSha256, JSON.stringify(manifest), userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_FREEZE", "event_snapshot", String(snapIns.rows[0].id), {
      match_id: matchId,
      content_sha256: contentSha256,
      revision_count: revisionIds.length,
    });

    return { status: 200, data: { snapshot: snapIns.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "policy_propose", rate, kind? }
 * Allowed roles: qa_lead, admin (Pack Table 4.2).
 */
export async function postQaPolicyPropose(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { rate: number; kind?: string }
): Promise<QaResult> {
  if (!["qa_lead", "admin"].includes(userRole)) {
    return { status: 403, error: "forbidden", error_ar: "اقتراح سياسة العينة متاح لقائد الجودة والمدير فقط" };
  }
  if (typeof body.rate !== "number" || !Number.isFinite(body.rate) || body.rate < 0 || body.rate > 1) {
    return { status: 400, error: "invalid_rate", error_ar: "نسبة العينة يجب أن تكون بين 0 و 1" };
  }
  const rate = body.rate;
  const policyKind = body.kind ? String(body.kind).trim() : "all";
  if (!policyKind) {
    return { status: 400, error: "invalid_kind", error_ar: "نوع السياسة غير صالح" };
  }

  return withTenant(pool, clubId, async (c) => {
    const ins = await c.query(
      `INSERT INTO qa_pending_signature (club_id, kind, payload, signer_id)
       VALUES ($1, 'sample_policy', $2, $3)
       RETURNING *`,
      [clubId, JSON.stringify({ rate, kind: policyKind }), userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_POLICY_PROPOSE", "qa_pending_signature", String(ins.rows[0].id), {
      rate,
      kind: policyKind,
    });

    return { status: 200, data: { pending: ins.rows[0] } };
  });
}

/**
 * POST /api/qa { op: "policy_sign", pending_id }
 * Allowed roles: qa_lead, admin (Pack Table 4.2). Requires signer_a <> signer_b.
 */
export async function postQaPolicySign(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  body: { pending_id: number }
): Promise<QaResult> {
  if (!["qa_lead", "admin"].includes(userRole)) {
    return { status: 403, error: "forbidden", error_ar: "اعتماد سياسة العينة متاح لقائد الجودة والمدير فقط" };
  }
  const pendingId = Number(body.pending_id);
  if (!pendingId) {
    return { status: 400, error: "pending_id_required", error_ar: "معرف المقترح المعلق مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    await c.query(`SELECT pg_advisory_xact_lock(hashtext('policy_sign:' || $1::text))`, [pendingId]);
    const pRes = await c.query(
      `SELECT * FROM qa_pending_signature
        WHERE id = $1 AND club_id = $2 AND kind = 'sample_policy'`,
      [pendingId, clubId]
    );
    if (pRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المقترح غير موجود" };
    }
    const pending = pRes.rows[0];

    const alreadyRes = await c.query(
      `SELECT 1 FROM audit_log
        WHERE club_id = $1 AND action = 'QA_POLICY_SIGN' AND (payload->>'pending_id')::int = $2
        LIMIT 1`,
      [clubId, pendingId]
    );
    if (alreadyRes.rows.length > 0) {
      return { status: 409, error: "already_signed", error_ar: "تم اعتماد هذا المقترح بالفعل" };
    }

    if (Number(pending.signer_id) === userId) {
      return {
        status: 400,
        error: "same_signer",
        error_ar: "اعتماد سياسة العينة يتطلب توقيع شخصين مختلفين",
      };
    }

    const rate = Number(pending.payload?.rate);
    const policyKind = String(pending.payload?.kind || "all");

    const polIns = await c.query(
      `INSERT INTO qa_sample_policy (club_id, rate, kind, signer_a, signer_b, signed_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       RETURNING *`,
      [clubId, rate, policyKind, pending.signer_id, userId]
    );

    await writeQaAudit(c, userId, clubId, "QA_POLICY_SIGN", "qa_sample_policy", String(polIns.rows[0].id), {
      pending_id: pendingId,
      rate,
      kind: policyKind,
      signer_a: pending.signer_id,
      signer_b: userId,
    });

    return { status: 200, data: { policy: polIns.rows[0], pending_id: pendingId } };
  });
}
