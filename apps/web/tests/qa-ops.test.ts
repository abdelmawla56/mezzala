// apps/web/tests/qa-ops.test.ts
/**
 * Vitest Test Suite for Phase 4a QA Operations (/api/qa)
 *
 * Implements:
 * 1. Role x GET Op matrix: Table-driven verification of allowed vs 403 refused roles for all 8 roles x 10 GET ops.
 * 2. Blindness rule: Blind-pass holder can only see own pass items in queue; accessing item from primary pass returns 403.
 * 3. isOwn flag: Accurate per-user tagging on revisions in queue and item details.
 * 4. Cross-tenant isolation: Other club's match ID returns 404.
 * 5. Empty-but-valid match returns 200 with empty structures.
 * 6. Signoff checklist item flipping: Step-by-step verification that each blocking item flips and can_sign becomes true.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET, POST } from "../app/api/qa/route.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";

const QA_GET_OPS = [
  "home",
  "queue",
  "item",
  "adjudications",
  "policy",
  "sources",
  "agreement",
  "signoff",
  "snapshot",
  "run",
] as const;

type QaGetOp = (typeof QA_GET_OPS)[number];

// Table 4.2 Allowed Roles Matrix
const ALLOWED_ROLES_PER_QA_OP: Record<QaGetOp, Role[]> = {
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

describe("Phase 4a: /api/qa Operations Specification Compliance (Pack §4.2, Table 4.2)", () => {
  const roleTokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};

  let gclubMatchId: number;
  let gclubEmptyMatchId: number;
  let test000MatchId: number;
  let pass1Id: number; // primary
  let pass2Id: number; // blind_second
  let ann1Id: number; // in pass1
  let ann2Id: number; // in pass2
  let runId: number;
  let createdSessionTokens: string[] = [];

  beforeAll(async () => {
    // 1. Fetch seeded users and create active sessions
    for (const role of ROLES) {
      const email =
        role === "annotator"
          ? "annotator1@mezzala.test"
          : role === "qa_lead"
          ? "qalead@mezzala.test"
          : `${role}@mezzala.test`;
      const res = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
      if (res.rows[0]) {
        const uId = res.rows[0].id;
        userIds[role] = uId;
        const rawToken = randomBytes(32).toString("hex");
        const tokenHash = createHash("sha256").update(rawToken).digest("hex");
        createdSessionTokens.push(tokenHash);
        await pool.query(
          `INSERT INTO sessions (token_hash, user_id, expires_at)
           VALUES ($1, $2, NOW() + interval '7 days')`,
          [tokenHash, uId]
        );
        roleTokens[role] = rawToken;
      }
    }

    // 2. Setup test fixture data in GCLUB
    await withTenant(pool, "GCLUB", async (c) => {
      // Empty valid match
      const emptyMatch = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'TEST_QA_EMPTY_MATCH', '2026-11-26', 'QA Empty League')
         RETURNING id`
      );
      gclubEmptyMatchId = emptyMatch.rows[0].id;

      // Populated match
      const match = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'TEST_QA_POPULATED_MATCH', '2026-11-26', 'QA Championship')
         RETURNING id`
      );
      gclubMatchId = match.rows[0].id;

      // Passes: Primary (user annotator) and Blind (user 4)
      const annotatorId = userIds["annotator"];
      const p1 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'primary', false, 'open')
         RETURNING id`,
        [gclubMatchId, annotatorId]
      );
      pass1Id = p1.rows[0].id;

      const p2 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, 4, 'trial', false, 'open')
         RETURNING id`,
        [gclubMatchId]
      );
      pass2Id = p2.rows[0].id;

      // Annotations on pass 1
      const a1 = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_TEST_OP_1', $3)
         RETURNING id`,
        [gclubMatchId, pass1Id, annotatorId]
      );
      ann1Id = a1.rows[0].id;

      await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
         VALUES ('GCLUB', $1, 1, 'pass', 'own', 12000, 12000, 'active', $2)`,
        [ann1Id, annotatorId]
      );

      // Annotations on pass 2
      const a2 = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_TEST_OP_2', 4)
         RETURNING id`,
        [gclubMatchId, pass2Id]
      );
      ann2Id = a2.rows[0].id;

      await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
         VALUES ('GCLUB', $1, 1, 'shot', 'own', 25000, 25000, 'active', 4)`,
        [ann2Id]
      );

      // Analysis run row
      const aRun = await c.query(
        `INSERT INTO analysis_run (club_id, match_id, engine_version, status)
         VALUES ('GCLUB', $1, 'mz-metrics-ts@0.1', 'done')
         RETURNING id`,
        [gclubMatchId]
      );
      runId = aRun.rows[0].id;
    });

    // Cross-tenant match in TEST-000
    await withTenant(pool, "TEST-000", async (c) => {
      const match = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'TEST000_QA_ISOLATED', '2026-11-26', 'Isolated Cup')
         RETURNING id`
      );
      test000MatchId = match.rows[0].id;
    });
  });

  afterAll(async () => {
    if (process.env.DATABASE_URL_OWNER) {
      const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
      try {
        await owner.query("SET session_replication_role = replica;");
        await owner.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE client_op_id LIKE 'QA_TEST_%')");
        await owner.query("DELETE FROM annotation WHERE client_op_id LIKE 'QA_TEST_%'");
        await owner.query("DELETE FROM tagging_pass WHERE match_id IN ($1, $2)", [gclubMatchId, gclubEmptyMatchId]);
        await owner.query("DELETE FROM analysis_run WHERE id = $1", [runId]);
        await owner.query("DELETE FROM tg_coverage WHERE pass_id IN ($1, $2)", [pass1Id, pass2Id]);
        await owner.query("DELETE FROM counting_assignment WHERE match_id = $1", [gclubMatchId]);
        await owner.query("DELETE FROM qa_decision WHERE annotation_id IN ($1, $2)", [ann1Id, ann2Id]);
        await owner.query("DELETE FROM adjudication WHERE match_id = $1", [gclubMatchId]);
        await owner.query("DELETE FROM tg_minors WHERE match_id = $1", [gclubMatchId]);
        await owner.query("DELETE FROM qa_sample_policy WHERE rate = 0.50");
        await owner.query("DELETE FROM tg_match WHERE id IN ($1, $2)", [gclubMatchId, gclubEmptyMatchId]);
        await owner.query("DELETE FROM tg_match WHERE id = $1", [test000MatchId]);
        await owner.query("SET session_replication_role = DEFAULT;");
      } catch (err: any) {
        console.warn("Cleanup error in qa-ops.test.ts:", err.message);
      } finally {
        await owner.end().catch(() => {});
      }
    }

    if (createdSessionTokens.length > 0) {
      await pool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionTokens]);
    }
  });

  // ── 1. Table-Driven Role Matrix (all 8 roles x 10 GET ops) ──────
  describe("1. Table-Driven Role x GET Op Permissions (Table 4.2)", () => {
    for (const op of QA_GET_OPS) {
      for (const role of ROLES) {
        const isAllowed = ALLOWED_ROLES_PER_QA_OP[op].includes(role);

        it(`GET /api/qa?op=${op} as role=${role} -> ${isAllowed ? "allowed (200)" : "forbidden (403)"}`, async () => {
          const token = roleTokens[role];
          const url = new URL("http://localhost:3600/api/qa");
          url.searchParams.set("op", op);

          // Add required params for specific ops
          if (op === "queue" || op === "signoff" || op === "snapshot") {
            url.searchParams.set("match_id", String(gclubMatchId));
          } else if (op === "item") {
            url.searchParams.set("item_id", String(ann1Id));
          } else if (op === "run") {
            url.searchParams.set("run_id", String(runId));
          }

          const req = new Request(url.toString(), {
            method: "GET",
            headers: {
              Cookie: `mz_session=${token}`,
            },
          });

          const res = await GET(req);

          if (isAllowed) {
            expect(res.status).toBe(200);
            const data = await res.json();
            expect(data).toBeDefined();
          } else {
            expect(res.status).toBe(403);
            const data = await res.json();
            expect(data.error).toBe("forbidden");
            expect(data.error_ar).toBeDefined();
          }
        });
      }
    }
  });

  // ── 2. Blindness Rule & isOwn Flag ──────
  describe("2. Blindness Rule and isOwn Flag Enforcement", () => {
    let blindMatchId: number;
    let bPrimaryPassId: number;
    let bBlindPassId: number;
    let bPrimaryAnnId: number;
    let bBlindAnnId: number;

    beforeAll(async () => {
      await withTenant(pool, "GCLUB", async (c) => {
        const m = await c.query(
          `INSERT INTO tg_match (club_id, code, match_date, competition)
           VALUES ('GCLUB', 'TEST_BLIND_ISOLATION_MATCH', '2026-11-26', 'Blind Cup')
           RETURNING id`
        );
        blindMatchId = m.rows[0].id;

        const p1 = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
           VALUES ('GCLUB', $1, 7, 'primary', false, 'open') RETURNING id`,
          [blindMatchId]
        );
        bPrimaryPassId = p1.rows[0].id;

        const p2 = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
           VALUES ('GCLUB', $1, 4, 'blind_second', true, 'open') RETURNING id`,
          [blindMatchId]
        );
        bBlindPassId = p2.rows[0].id;

        const a1 = await c.query(
          `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
           VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_BLIND_OP_1', 7) RETURNING id`,
          [blindMatchId, bPrimaryPassId]
        );
        bPrimaryAnnId = a1.rows[0].id;
        await c.query(
          `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
           VALUES ('GCLUB', $1, 1, 'pass', 'own', 10000, 10000, 'active', 7)`,
          [bPrimaryAnnId]
        );

        const a2 = await c.query(
          `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
           VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_BLIND_OP_2', 4) RETURNING id`,
          [blindMatchId, bBlindPassId]
        );
        bBlindAnnId = a2.rows[0].id;
        await c.query(
          `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
           VALUES ('GCLUB', $1, 1, 'shot', 'own', 15000, 15000, 'active', 4)`,
          [bBlindAnnId]
        );
      });
    });

    afterAll(async () => {
      if (process.env.DATABASE_URL_OWNER) {
        const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
        try {
          await owner.query("SET session_replication_role = replica;");
          await owner.query("DELETE FROM annotation_revision WHERE annotation_id IN ($1, $2)", [bPrimaryAnnId, bBlindAnnId]);
          await owner.query("DELETE FROM annotation WHERE id IN ($1, $2)", [bPrimaryAnnId, bBlindAnnId]);
          await owner.query("DELETE FROM tagging_pass WHERE match_id = $1", [blindMatchId]);
          await owner.query("DELETE FROM tg_match WHERE id = $1", [blindMatchId]);
          await owner.query("SET session_replication_role = DEFAULT;");
        } finally {
          await owner.end().catch(() => {});
        }
      }
    });

    it("blind-pass holder only sees revisions from their own blind pass in queue", async () => {
      const rawToken = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
      createdSessionTokens.push(tokenHash);
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at)
         VALUES ($1, 4, NOW() + interval '7 days')`,
        [tokenHash]
      );

      const req = new Request(`http://localhost:3600/api/qa?op=queue&match_id=${blindMatchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${rawToken}` },
      });

      const res = await GET(req);
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.is_blind_filtered).toBe(true);
      expect(Object.keys(data.tiers)).toEqual(["unknown", "duplicate", "link", "disagreement", "ai", "sample"]);
      expect(data.tiers.ai).toEqual([]);
      const allItems = data.items;
      expect(allItems.length).toBeGreaterThan(0);
      for (const item of allItems) {
        expect(item.pass_id).toBe(bBlindPassId);
        expect(item.isOwn).toBe(true);
      }
    });

    it("blind-pass holder querying an item from a different pass receives 403 forbidden", async () => {
      const rawToken = randomBytes(32).toString("hex");
      const tokenHash = createHash("sha256").update(rawToken).digest("hex");
      createdSessionTokens.push(tokenHash);
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at)
         VALUES ($1, 4, NOW() + interval '7 days')`,
        [tokenHash]
      );

      const req = new Request(`http://localhost:3600/api/qa?op=item&item_id=${bPrimaryAnnId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${rawToken}` },
      });

      const res = await GET(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
      expect(data.error_ar).toBeDefined();
    });

    it("non-blind reviewer (qa_lead) sees all passes and accurate isOwn flags", async () => {
      const req = new Request(`http://localhost:3600/api/qa?op=queue&match_id=${blindMatchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${roleTokens["qa_lead"]}` },
      });

      const res = await GET(req);
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.is_blind_filtered).toBe(false);
      expect(Object.keys(data.tiers)).toEqual(["unknown", "duplicate", "link", "disagreement", "ai", "sample"]);
      expect(data.tiers.ai).toEqual([]);
      const allItems = data.items;
      const passIds = new Set(allItems.map((i: any) => i.pass_id));
      expect(passIds.has(bPrimaryPassId)).toBe(true);
      expect(passIds.has(bBlindPassId)).toBe(true);

      for (const item of allItems) {
        expect(item.isOwn).toBe(false);
      }
    });
  });

  // ── 3. Cross-Tenant ID Lookup ──────
  describe("3. Cross-Tenant Isolation", () => {
    it("accessing match from TEST-000 while acting in GCLUB returns 404 not_found", async () => {
      const req = new Request(`http://localhost:3600/api/qa?op=queue&match_id=${test000MatchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${roleTokens["qa_lead"]}` },
      });

      const res = await GET(req);
      expect(res.status).toBe(404);
      const data = await res.json();
      expect(data.error).toBe("not_found");
    });
  });

  // ── 4. Empty-but-Valid Match ──────
  describe("4. Empty-but-Valid Match Returns 200", () => {
    it("queue, signoff, snapshot return 200 with initialized empty structures", async () => {
      const qaToken = roleTokens["qa_lead"];

      const qRes = await GET(
        new Request(`http://localhost:3600/api/qa?op=queue&match_id=${gclubEmptyMatchId}`, {
          method: "GET",
          headers: { Cookie: `mz_session=${qaToken}` },
        })
      );
      expect(qRes.status).toBe(200);
      const qData = await qRes.json();
      expect(qData.total_items).toBe(0);
      expect(Object.keys(qData.tiers)).toEqual(["unknown", "duplicate", "link", "disagreement", "ai", "sample"]);
      expect(qData.tiers.unknown).toEqual([]);
      expect(qData.tiers.ai).toEqual([]);

      const sRes = await GET(
        new Request(`http://localhost:3600/api/qa?op=signoff&match_id=${gclubEmptyMatchId}`, {
          method: "GET",
          headers: { Cookie: `mz_session=${qaToken}` },
        })
      );
      expect(sRes.status).toBe(200);
      const sData = await sRes.json();
      expect(sData.can_sign).toBe(false);
      expect(sData.checklist.blocking.passes_submitted).toBe(false);

      const snapRes = await GET(
        new Request(`http://localhost:3600/api/qa?op=snapshot&match_id=${gclubEmptyMatchId}`, {
          method: "GET",
          headers: { Cookie: `mz_session=${qaToken}` },
        })
      );
      expect(snapRes.status).toBe(200);
      const snapData = await snapRes.json();
      expect(snapData.snapshot).toBeNull();
    });
  });

  // ── 5. Signoff Checklist Calculation & Item Flipping ──────
  describe("5. Signoff Checklist Calculation and State Flipping", () => {
    let signMatchId: number;
    let signPassId: number;
    let signAnnId: number;
    let signRevId: number;

    it("step-by-step checklist flipping asserts each blocking requirement", async () => {
      const qaToken = roleTokens["qa_lead"];

      // Setup dedicated match
      await withTenant(pool, "GCLUB", async (c) => {
        const m = await c.query(
          `INSERT INTO tg_match (club_id, code, match_date, competition)
           VALUES ('GCLUB', 'QA_CHECKLIST_FLIP_MATCH', '2026-11-26', 'Cup')
           RETURNING id`
        );
        signMatchId = m.rows[0].id;

        // Open pass
        const p = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
           VALUES ('GCLUB', $1, 3, 'primary', 'open')
           RETURNING id`,
          [signMatchId]
        );
        signPassId = p.rows[0].id;

        // Annotation
        const flipOpId = `QA_FLIP_OP_${Date.now()}`;
        const a = await c.query(
          `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
           VALUES ('GCLUB', $1, $2, 'event', 'human', $3, 3)
           RETURNING id`,
          [signMatchId, signPassId, flipOpId]
        );
        signAnnId = a.rows[0].id;

        const rev = await c.query(
          `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, created_by)
           VALUES ('GCLUB', $1, 1, 'pass', 'own', 10000, 'active', 3)
           RETURNING id`,
          [signAnnId]
        );
        signRevId = rev.rows[0].id;

        // Unresolved adjudication
        await c.query(
          `INSERT INTO adjudication (club_id, match_id, annotation_ids, question, status)
           VALUES ('GCLUB', $1, ARRAY[$2::int], 'Questionable pass', 'open')`,
          [signMatchId, signAnnId]
        );
      });

      const getChecklist = async () => {
        const res = await GET(
          new Request(`http://localhost:3600/api/qa?op=signoff&match_id=${signMatchId}`, {
            method: "GET",
            headers: { Cookie: `mz_session=${qaToken}` },
          })
        );
        const data = await res.json();
        return data;
      };

      // State 0: All blocking items false
      let s = await getChecklist();
      expect(s.checklist.blocking.passes_submitted).toBe(false);
      expect(s.checklist.blocking.coverage_declared).toBe(false);
      expect(s.checklist.blocking.counting_assigned).toBe(false);
      expect(s.checklist.blocking.queue_empty).toBe(false);
      expect(s.checklist.blocking.adjudications_closed).toBe(false);
      expect(s.checklist.blocking.sampling_policy).toBe(false);
      expect(s.checklist.non_blocking.minors_declared).toBe(false);
      expect(s.can_sign).toBe(false);

      // Flip 1: passes_submitted -> submit pass
      await withTenant(pool, "GCLUB", (c) =>
        c.query("UPDATE tagging_pass SET status = 'submitted' WHERE id = $1", [signPassId])
      );
      s = await getChecklist();
      expect(s.checklist.blocking.passes_submitted).toBe(true);
      expect(s.can_sign).toBe(false);

      // Flip 2: coverage_declared -> declare coverage
      await withTenant(pool, "GCLUB", (c) =>
        c.query(
          `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
           VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass'])`,
          [signPassId]
        )
      );
      s = await getChecklist();
      expect(s.checklist.blocking.coverage_declared).toBe(true);
      expect(s.can_sign).toBe(false);

      // Flip 3: counting_assigned -> assign counting pass
      await withTenant(pool, "GCLUB", (c) =>
        c.query(
          `INSERT INTO counting_assignment (club_id, match_id, side, period, term_code, pass_id)
           VALUES ('GCLUB', $1, 'own', 1, 'pass', $2)`,
          [signMatchId, signPassId]
        )
      );
      s = await getChecklist();
      expect(s.checklist.blocking.counting_assigned).toBe(true);
      expect(s.can_sign).toBe(false);

      // Flip 4: queue_empty -> QA decision exists on counting revision (snapshot.ts:47)
      await withTenant(pool, "GCLUB", (c) =>
        c.query(
          `INSERT INTO qa_decision (club_id, annotation_id, revision_id, decision, decided_by)
           VALUES ('GCLUB', $1, $2, 'accept', 2)`,
          [signAnnId, signRevId]
        )
      );
      s = await getChecklist();
      expect(s.checklist.blocking.queue_empty).toBe(true);
      expect(s.can_sign).toBe(false);

      // Flip 5: adjudications_closed -> close adjudication
      await withTenant(pool, "GCLUB", (c) =>
        c.query("UPDATE adjudication SET status = 'resolved' WHERE match_id = $1", [signMatchId])
      );
      s = await getChecklist();
      expect(s.checklist.blocking.adjudications_closed).toBe(true);
      expect(s.can_sign).toBe(false);

      // Flip 6: sampling_policy -> active qa_sample_policy exists
      await withTenant(pool, "GCLUB", (c) =>
        c.query(
          `INSERT INTO qa_sample_policy (club_id, rate, kind, signer_a, signer_b, signed_at)
           VALUES ('GCLUB', 0.50, 'dual', 1, 2, NOW())`
        )
      );
      s = await getChecklist();
      expect(s.checklist.blocking.sampling_policy).toBe(true);

      // All blocking items met -> can_sign becomes TRUE even though minors_declared is still false!
      expect(s.checklist.non_blocking.minors_declared).toBe(false);
      expect(s.can_sign).toBe(true);

      // Flip non-blocking: minors_declared
      await withTenant(pool, "GCLUB", async (c) => {
        await c.query(`INSERT INTO tg_minors (club_id, match_id, side, status) VALUES ('GCLUB', $1, 'own', 'none')`, [signMatchId]);
        await c.query(`INSERT INTO tg_minors (club_id, match_id, side, status) VALUES ('GCLUB', $1, 'opp', 'none')`, [signMatchId]);
      });
      s = await getChecklist();
      expect(s.checklist.non_blocking.minors_declared).toBe(true);
      expect(s.can_sign).toBe(true);

      // Cleanup
      if (process.env.DATABASE_URL_OWNER) {
        const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
        try {
          await owner.query("SET session_replication_role = replica;");
          await owner.query("DELETE FROM tg_minors WHERE match_id = $1", [signMatchId]);
          await owner.query("DELETE FROM qa_sample_policy WHERE rate = 0.50");
          await owner.query("DELETE FROM adjudication WHERE match_id = $1", [signMatchId]);
          await owner.query("DELETE FROM qa_decision WHERE annotation_id = $1", [signAnnId]);
          await owner.query("DELETE FROM counting_assignment WHERE match_id = $1", [signMatchId]);
          await owner.query("DELETE FROM tg_coverage WHERE pass_id = $1", [signPassId]);
          await owner.query("DELETE FROM annotation_revision WHERE id = $1", [signRevId]);
          await owner.query("DELETE FROM annotation WHERE id = $1", [signAnnId]);
          await owner.query("DELETE FROM tagging_pass WHERE id = $1", [signPassId]);
          await owner.query("DELETE FROM tg_match WHERE id = $1", [signMatchId]);
          await owner.query("SET session_replication_role = DEFAULT;");
        } finally {
          await owner.end().catch(() => {});
        }
      }
    });
  });

  // ── 6. Phase 4a POST Stub Refusals ──────
  describe("6. Phase 4a POST Operations Return 501", () => {
    it("POST /api/qa with op=run returns 501 not_implemented", async () => {
      const req = new Request("http://localhost:3600/api/qa", {
        method: "POST",
        headers: {
          Cookie: `mz_session=${roleTokens["qa_lead"]}`,
          "Content-Type": "application/json",
          Origin: process.env.WEB_ORIGIN || "http://localhost:3601",
        },
        body: JSON.stringify({ op: "run", match_id: gclubMatchId }),
      });

      const res = await POST(req);
      expect(res.status).toBe(501);
      const data = await res.json();
      expect(data.error).toBe("not_implemented");
      expect(data.error_ar).toBeDefined();
    });

    it("POST /api/qa with op=decide returns 501 not_implemented", async () => {
      const req = new Request("http://localhost:3600/api/qa", {
        method: "POST",
        headers: {
          Cookie: `mz_session=${roleTokens["qa_lead"]}`,
          "Content-Type": "application/json",
          Origin: process.env.WEB_ORIGIN || "http://localhost:3601",
        },
        body: JSON.stringify({ op: "decide", item_id: ann1Id, decision: "accept" }),
      });

      const res = await POST(req);
      expect(res.status).toBe(501);
      const data = await res.json();
      expect(data.error).toBe("not_implemented");
      expect(data.error_ar).toBeDefined();
    });
  });

  // ── 7. Six Canonical Doubt Tiers (Pack lib/qa/queue.ts) ──────
  describe("7. Six Doubt Tiers: unknown, duplicate, link, disagreement, ai (empty), sample", () => {
    it("categorizes and orders items across all 6 tiers with ai always empty", async () => {
      let tierMatchId = 0;
      let pId = 0;
      let p2Id = 0;
      const annIds: number[] = [];

      await withTenant(pool, "GCLUB", async (c) => {
        const m = await c.query(
          `INSERT INTO tg_match (club_id, code, match_date, competition)
           VALUES ('GCLUB', 'QA_TIERS_TEST_MATCH', '2026-11-27', 'Tiers Cup')
           RETURNING id`
        );
        tierMatchId = m.rows[0].id;

        const p1 = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
           VALUES ('GCLUB', $1, 7, 'primary', 'open') RETURNING id`,
          [tierMatchId]
        );
        pId = p1.rows[0].id;

        const p2 = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
           VALUES ('GCLUB', $1, 4, 'trial', 'open') RETURNING id`,
          [tierMatchId]
        );
        p2Id = p2.rows[0].id;

        const insertAnn = async (passId: number, opSuffix: string, term: string, videoMs: number, state: string, qualifiers: any, locationState: string) => {
          const a = await c.query(
            `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
             VALUES ('GCLUB', $1, $2, 'event', 'human', $3, 7) RETURNING id`,
            [tierMatchId, passId, `QA_TIER_${opSuffix}_${Date.now()}`]
          );
          const aId = a.rows[0].id;
          annIds.push(aId);
          const r = await c.query(
            `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, qualifiers, location_state, created_by)
             VALUES ('GCLUB', $1, 1, $2, 'own', $3, $4, $5, $6, 7) RETURNING id`,
            [aId, term, videoMs, state, JSON.stringify(qualifiers), locationState]
          );
          return { aId, rId: r.rows[0].id };
        };

        // 1. unknown (qualifier outcome='unknown')
        await insertAnn(pId, "UNK", "pass", 5000, "active", { outcome: "unknown" }, "entered");
        // 2. duplicate (two passes with same term='shot' within 1500ms)
        await insertAnn(pId, "DUP1", "shot", 20000, "active", { outcome: "saved" }, "entered");
        await insertAnn(p2Id, "DUP2", "shot", 20500, "active", { outcome: "saved" }, "entered");
        // 3. link (withdrawn revision)
        await insertAnn(pId, "LINK", "clearance", 30000, "withdrawn", {}, "entered");
        // 4. disagreement (open adjudication)
        const dis = await insertAnn(pId, "DIS", "tackle", 40000, "active", { outcome: "won" }, "entered");
        await c.query(
          `INSERT INTO adjudication (club_id, match_id, annotation_ids, question, status)
           VALUES ('GCLUB', $1, ARRAY[$2::int], 'Tackle dispute', 'open')`,
          [tierMatchId, dis.aId]
        );
        // 5. sample (standard active revision)
        await insertAnn(pId, "SAMP", "carry", 50000, "active", {}, "entered");
      });

      const res = await GET(
        new Request(`http://localhost:3600/api/qa?op=queue&match_id=${tierMatchId}`, {
          method: "GET",
          headers: { Cookie: `mz_session=${roleTokens["qa_lead"]}` },
        })
      );
      expect(res.status).toBe(200);
      const data = await res.json();

      expect(data.tier_order).toEqual(["unknown", "duplicate", "link", "disagreement", "ai", "sample"]);
      expect(Object.keys(data.tiers)).toEqual(["unknown", "duplicate", "link", "disagreement", "ai", "sample"]);
      expect(data.tiers.unknown.length).toBe(1);
      expect(data.tiers.duplicate.length).toBe(2);
      expect(data.tiers.link.length).toBe(1);
      expect(data.tiers.disagreement.length).toBe(1);
      expect(data.tiers.ai).toEqual([]);
      expect(data.tiers.sample.length).toBe(1);
      expect(data.items.map((i: any) => i.doubt_tier)).toEqual([
        "unknown",
        "duplicate",
        "duplicate",
        "link",
        "disagreement",
        "sample",
      ]);

      if (process.env.DATABASE_URL_OWNER) {
        const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
        try {
          await owner.query("SET session_replication_role = replica;");
          await owner.query("DELETE FROM adjudication WHERE match_id = $1", [tierMatchId]);
          await owner.query("DELETE FROM annotation_revision WHERE annotation_id = ANY($1::int[])", [annIds]);
          await owner.query("DELETE FROM annotation WHERE id = ANY($1::int[])", [annIds]);
          await owner.query("DELETE FROM tagging_pass WHERE match_id = $1", [tierMatchId]);
          await owner.query("DELETE FROM tg_match WHERE id = $1", [tierMatchId]);
          await owner.query("SET session_replication_role = DEFAULT;");
        } finally {
          await owner.end().catch(() => {});
        }
      }
    });
  });
});
