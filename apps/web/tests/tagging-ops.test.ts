// apps/web/tests/tagging-ops.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET, POST } from "../app/api/tagging/route.ts";
import { rederivePeriodMs } from "../lib/tagging/store.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";

const OPS = [
  "matches",
  "match",
  "teams",
  "squad",
  "pass",
  "annotations",
  "history",
  "model_rows",
  "templates",
  "taggers",
  "assignments",
  "progress",
  "profile",
] as const;

type Op = (typeof OPS)[number];

// Allowed roles map per Developer Pack §4.1 table, pages 75–76
const ALLOWED_ROLES_PER_OP: Record<Op, Role[]> = {
  matches: ["annotator", "qa_lead", "analyst", "admin"],
  match: ["annotator", "qa_lead", "analyst", "admin"],
  teams: ["annotator", "qa_lead", "analyst", "admin"],
  squad: ["annotator", "qa_lead", "analyst", "admin"],
  pass: ["annotator", "qa_lead", "analyst", "admin"],
  annotations: ["annotator", "qa_lead", "analyst", "admin"],
  history: ["annotator", "qa_lead", "analyst", "admin"],
  model_rows: ["annotator", "qa_lead", "analyst", "admin", "coach", "td", "board", "player"], // Gate is pass owner; role check itself allows owner
  templates: ["annotator", "qa_lead", "analyst", "admin"],
  taggers: ["qa_lead", "admin"],
  assignments: ["qa_lead"],
  progress: ["qa_lead", "admin", "analyst"],
  profile: ["annotator", "qa_lead", "analyst", "admin", "coach", "td", "board", "player"], // qa_lead or self
};

describe("Phase 2: /api/tagging GET Ops Specification Compliance (Pack §4.1)", () => {
  const roleTokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};

  let gclubMatchId: number;
  let gclubEmptyMatchId: number;
  let test000MatchId: number;
  let gclubOpenPassId: number;
  let gclubBlindPassId: number;
  let gclubAnnotationId: number;
  let analystAnnotationId: number;
  let gclubModelAnnotationId: number;

  beforeAll(async () => {
    // 1. Fetch seeded users for each role and create active sessions
    for (const role of ROLES) {
      const email = role === "annotator"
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
         VALUES ('GCLUB', 'TEST_EMPTY_MATCH', '2026-11-20', 'Test League')
         RETURNING id`
      );
      gclubEmptyMatchId = emptyMatch.rows[0].id;

      // Populated match
      const match = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'TEST_PHASE2_MATCH', '2026-11-21', 'Championship')
         RETURNING id`
      );
      gclubMatchId = match.rows[0].id;

      // Sync set & anchors
      const sync = await c.query(
        `INSERT INTO sync_set (club_id, match_id, version) VALUES ('GCLUB', $1, 1) RETURNING id`,
        [gclubMatchId]
      );
      await c.query(
        `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
         VALUES ('GCLUB', $1, 1, 'kickoff', 60000, 0)`,
        [sync.rows[0].id]
      );

      // Open non-blind pass owned by annotator
      const annotatorId = userIds["annotator"];
      const pass1 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status, saw_model_output)
         VALUES ('GCLUB', $1, $2, 'primary', false, 'open', false)
         RETURNING id`,
        [gclubMatchId, annotatorId]
      );
      gclubOpenPassId = pass1.rows[0].id;

      // Blind pass on same match owned by analyst
      const analystId = userIds["analyst"];
      const pass2 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open')
         RETURNING id`,
        [gclubMatchId, analystId]
      );
      gclubBlindPassId = pass2.rows[0].id;

      // Annotation created by annotator
      const clientOpId = `test_ann_${Date.now()}`;
      const ann = await c.query(
        `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
         VALUES ('GCLUB', $1, 'event', 'human', $2, $3, $4)
         RETURNING id`,
        [gclubMatchId, gclubOpenPassId, annotatorId, clientOpId]
      );
      gclubAnnotationId = ann.rows[0].id;

      await c.query(
        `INSERT INTO annotation_revision (annotation_id, rev, term_code, side, video_ms, period, period_ms)
         VALUES ($1, 1, 'pass', 'own', 75000, 1, 999999)`,
        [gclubAnnotationId]
      );

      // Annotation created by analyst on their own pass
      const clientOpIdAnalyst = `test_ann_analyst_${Date.now()}`;
      const annAnalyst = await c.query(
        `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
         VALUES ('GCLUB', $1, 'event', 'human', $2, $3, $4)
         RETURNING id`,
        [gclubMatchId, gclubBlindPassId, analystId, clientOpIdAnalyst]
      );
      analystAnnotationId = annAnalyst.rows[0].id;
      await c.query(
        `INSERT INTO annotation_revision (annotation_id, rev, term_code, side, video_ms, period, period_ms)
         VALUES ($1, 1, 'pass', 'own', 76000, 1, 999999)`,
        [analystAnnotationId]
      );

      // Model-origin annotation (for Phase 2b blind visibility test)
      const modelAnn = await c.query(
        `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
         VALUES ('GCLUB', $1, 'event', 'model', $2, NULL, $3)
         RETURNING id`,
        [gclubMatchId, gclubOpenPassId, `test_model_ann_${Date.now()}`]
      );
      gclubModelAnnotationId = modelAnn.rows[0].id;
      await c.query(
        `INSERT INTO annotation_revision (annotation_id, rev, term_code, side, video_ms, period, period_ms)
         VALUES ($1, 1, 'shot', 'own', 80000, 1, 999999)`,
        [gclubModelAnnotationId]
      );
    });

    // 3. Setup fixture match in TEST-000 for cross-tenant 404 test
    await withTenant(pool, "TEST-000", async (c) => {
      const match = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'TEST000_ISOLATED_MATCH', '2026-11-22', 'Test000 League')
         RETURNING id`
      );
      test000MatchId = match.rows[0].id;
    });
  });

  afterAll(async () => {
    // Clean up created sessions
    for (const token of Object.values(roleTokens)) {
      const tokenHash = createHash("sha256").update(token).digest("hex");
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]).catch(() => {});
    }

    if (process.env.DATABASE_URL_OWNER) {
      const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
      try {
        await owner.query("SET session_replication_role = replica;");
        const matchIds = [gclubMatchId, gclubEmptyMatchId, test000MatchId].filter(Boolean);
        if (matchIds.length > 0) {
          const idsList = matchIds.join(",");
          await owner.query(`
            DELETE FROM annotation_revision WHERE annotation_id IN (
              SELECT id FROM annotation WHERE match_id IN (${idsList})
            )
          `);
          await owner.query(`DELETE FROM annotation WHERE match_id IN (${idsList})`);
          await owner.query(`
            DELETE FROM sync_anchor WHERE sync_set_id IN (
              SELECT id FROM sync_set WHERE match_id IN (${idsList})
            )
          `);
          await owner.query(`DELETE FROM sync_set WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tagging_pass WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_assignment WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_lineup WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_timeline WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_direction WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_minors WHERE match_id IN (${idsList})`);
          await owner.query(`DELETE FROM tg_match WHERE id IN (${idsList})`);
        }
        await owner.query("DELETE FROM tg_lineup WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')");
        await owner.query("DELETE FROM tg_timeline WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')");
        await owner.query("DELETE FROM tg_direction WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')");
        await owner.query("DELETE FROM tg_minors WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')");
        await owner.query(`
          DELETE FROM sync_anchor WHERE sync_set_id IN (
            SELECT id FROM sync_set WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')
          )
        `);
        await owner.query("DELETE FROM sync_set WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_MATCH_%' OR code LIKE 'DUP_TEST_%')");
        await owner.query("DELETE FROM tg_match WHERE code LIKE 'DUP_TEST_%' OR code LIKE 'FLOW_MATCH_%'");
        await owner.query("DELETE FROM tg_team WHERE code LIKE 'FLOW_TEAM_%'");
        await owner.query("DELETE FROM audit_log WHERE entity IN ('match', 'team', 'lineup', 'minors', 'timeline', 'direction', 'sync')");
        await owner.query("SET session_replication_role = DEFAULT;");
      } catch (err: any) {
        console.warn("Cleanup error in tagging-ops.test.ts:", err.message);
      } finally {
        await owner.end().catch(() => {});
      }
    }
  });

  // ── 1. Table-driven 104-cell Role x Op Matrix ────────────────
  describe("Role x Op Authorization Matrix (8 roles x 13 ops = 104 cells)", () => {
    const matrix: Array<{ role: Role; op: Op; allowed: boolean }> = [];

    for (const role of ROLES) {
      for (const op of OPS) {
        const allowedRoles = ALLOWED_ROLES_PER_OP[op];
        let allowed = allowedRoles.includes(role);

        // Special per-op constraints:
        // 'model_rows': pass owner only. In matrix, annotator owns gclubOpenPassId.
        if (op === "model_rows" && role !== "annotator") {
          allowed = false;
        }
        // 'profile': qa_lead or self. In matrix, non-qa_lead requesting another profile is refused.
        if (op === "profile" && role !== "qa_lead") {
          // testing access to someone else's profile (annotator)
          if (role !== "annotator") allowed = false;
        }

        matrix.push({ role, op, allowed });
      }
    }

    it("verifies 104 cells in role x op matrix", () => {
      expect(matrix.length).toBe(104);
    });

    describe.each(matrix)("Role '$role' on op '$op'", ({ role, op, allowed }) => {
      it(`evaluates to ${allowed ? "Allowed (non-403)" : "Refused (403 Forbidden)"}`, async () => {
        const token = roleTokens[role];
        expect(token, `Missing session token for role ${role}`).toBeDefined();

        let url = `http://localhost:3600/api/tagging?op=${op}`;
        if (op === "match") url += `&id=${gclubMatchId}`;
        if (op === "pass") url += `&id=${role === "analyst" ? gclubBlindPassId : gclubOpenPassId}`;
        if (op === "annotations") url += `&match=${gclubMatchId}`;
        if (op === "history") url += `&ann=${role === "analyst" ? analystAnnotationId : gclubAnnotationId}`;
        if (op === "model_rows") url += `&pass=${gclubOpenPassId}`;
        if (op === "profile") url += `&user=${userIds["annotator"]}`;

        const req = new Request(url, {
          method: "GET",
          headers: { Cookie: `mz_session=${token}` },
        });

        const res = await GET(req);

        if (allowed) {
          expect(res.status).not.toBe(403);
          expect(res.status).toBeLessThan(400); // 200 OK
        } else {
          expect(res.status).toBe(403);
          const data = await res.json();
          expect(data.error).toBe("forbidden");
          expect(data.error_ar).toBeDefined();
        }
      });
    });
  });

  // ── 2. Blindness Rules & Flow A ──────────────────────────────
  describe("Blind-pass rules ('Blindness', Flow A)", () => {
    it("blind-pass holder cannot read other passes on the same match (403)", async () => {
      // Analyst holds blind pass on gclubMatchId; attempts to read annotator's pass
      const analystToken = roleTokens["analyst"];
      const req = new Request(`http://localhost:3600/api/tagging?op=pass&id=${gclubOpenPassId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${analystToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
      expect(data.error_ar).toContain("الوسم الأعمى");
    });

    it("model_rows refuses blind passes (403)", async () => {
      // Analyst requests model_rows on their own blind pass
      const analystToken = roleTokens["analyst"];
      const req = new Request(`http://localhost:3600/api/tagging?op=model_rows&pass=${gclubBlindPassId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${analystToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
      expect(data.error_ar).toContain("محجوب");
    });

    it("model_rows refuses non-owners (403)", async () => {
      // Admin requests model_rows on annotator's pass
      const adminToken = roleTokens["admin"];
      const req = new Request(`http://localhost:3600/api/tagging?op=model_rows&pass=${gclubOpenPassId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${adminToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
    });

    it("model_rows on first non-blind open sets saw_model_output = true", async () => {
      // Annotator requests model_rows on their open pass
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=model_rows&pass=${gclubOpenPassId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.saw_model_output).toBe(true);

      // Verify in database that saw_model_output is now true
      const check = await withTenant(pool, "GCLUB", async (c) =>
        c.query("SELECT saw_model_output FROM tagging_pass WHERE id = $1", [gclubOpenPassId])
      );
      expect(check.rows[0].saw_model_output).toBe(true);
    });

    it("annotations visibility: qa_lead sees all passes, others only their own", async () => {
      // 1. Annotator sees only their own
      const annotatorToken = roleTokens["annotator"];
      const annReq = new Request(`http://localhost:3600/api/tagging?op=annotations&match=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const annRes = await GET(annReq);
      const annData = await annRes.json();
      expect(annData.length).toBeGreaterThan(0);
      expect(annData.every((a: any) => a.annotation_author_id === userIds["annotator"] || a.pass_owner_id === userIds["annotator"])).toBe(true);

      // 2. QA Lead sees all
      const qaToken = roleTokens["qa_lead"];
      const qaReq = new Request(`http://localhost:3600/api/tagging?op=annotations&match=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${qaToken}` },
      });
      const qaRes = await GET(qaReq);
      const qaData = await qaRes.json();
      expect(qaData.length).toBeGreaterThan(0);
    });
  });

  // ── 3. Dynamic Sync Re-derivation ────────────────────────────
  describe("Sync Re-derivation (period_ms derived without writing revisions)", () => {
    it("pure derivation function calculates correct elapsed period_ms", () => {
      const anchors = [
        { period: 1, kind: "kickoff", video_ms: 60000, period_ms: 0 },
        { period: 2, kind: "kickoff", video_ms: 3600000, period_ms: 2700000 },
      ];
      // Event in period 1 at video_ms 75000 -> 0 + (75000 - 60000) = 15000 ms
      const p1 = rederivePeriodMs(anchors, 75000, 999999, 1);
      expect(p1).toBe(15000);

      // Event in period 2 at video_ms 3610000 -> 2700000 + (3610000 - 3600000) = 2710000 ms
      const p2 = rederivePeriodMs(anchors, 3610000, 999999, 2);
      expect(p2).toBe(2710000);
    });

    it("annotations endpoint returns re-derived period_ms while DB revision remains unchanged", async () => {
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=annotations&match=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const res = await GET(req);
      const data = await res.json();
      const testAnn = data.find((a: any) => a.annotation_id === gclubAnnotationId);
      expect(testAnn).toBeDefined();

      // DB row has stored period_ms = 999999
      // Re-derived period_ms: 0 + (75000 - 60000) = 15000
      expect(testAnn.period_ms).toBe(15000);

      // Verify that DB row was not rewritten (append-only contract)
      const dbRow = await withTenant(pool, "GCLUB", async (c) =>
        c.query("SELECT period_ms FROM annotation_revision WHERE annotation_id = $1", [gclubAnnotationId])
      );
      expect(Number(dbRow.rows[0].period_ms)).toBe(999999);
    });
  });

  // ── 4. Edge Cases: Empty Match & Tenant Isolation ────────────
  describe("Empty-but-valid match & Cross-tenant 404", () => {
    it("empty-but-valid match returns 200 with initialized empty structures", async () => {
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=match&id=${gclubEmptyMatchId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.match.id).toBe(gclubEmptyMatchId);
      expect(data.lineups).toEqual([]);
      expect(data.timeline).toEqual([]);
      expect(data.passes).toEqual([]);
      expect(data.assets).toEqual([]);
    });

    it("requesting another club's match id returns 404 not_found", async () => {
      // Match test000MatchId belongs to TEST-000, annotator in GCLUB requests it
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=match&id=${test000MatchId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(404);
      const data = await res.json();
      expect(data.error).toBe("not_found");
      expect(data.error_ar).toBeDefined();
    });
  });

  // ── 5. Templates & Canonical Taxonomy Specification ──────────
  describe("templates op: taxonomy data and can_edit flag", () => {
    it("returns can_edit=true for qa_lead and can_edit=false for others", async () => {
      const qaToken = roleTokens["qa_lead"];
      const qaRes = await GET(new Request("http://localhost:3600/api/tagging?op=templates", {
        headers: { Cookie: `mz_session=${qaToken}` },
      }));
      const qaData = await qaRes.json();
      expect(qaData.can_edit).toBe(true);

      const annToken = roleTokens["annotator"];
      const annRes = await GET(new Request("http://localhost:3600/api/tagging?op=templates", {
        headers: { Cookie: `mz_session=${annToken}` },
      }));
      const annData = await annRes.json();
      expect(annData.can_edit).toBe(false);

      // Verify canonical taxonomy payload contains all 17 terms
      expect(Object.keys(annData.taxonomy.terms).length).toBe(17);
      expect(annData.taxonomy.terms["pass"]).toBeDefined();
      expect(annData.taxonomy.terms["gk_action"]).toBeDefined();
    });
  });

  // ── 6. Phase 2b: history&ann= Model Visibility & Blind Pass ───
  describe("Phase 2b: history&ann= model-origin events visibility", () => {
    it("blind-pass holder is refused (403) from seeing model-origin events", async () => {
      // Analyst holds gclubBlindPassId (blind=true) on gclubMatchId
      const analystToken = roleTokens["analyst"];
      const req = new Request(`http://localhost:3600/api/tagging?op=history&ann=${gclubModelAnnotationId}`, {
        headers: { Cookie: `mz_session=${analystToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
      expect(data.error_ar).toBeDefined();
    });

    it("non-blind reader can see model-origin events (200 OK)", async () => {
      // Annotator holds open pass on gclubMatchId
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=history&ann=${gclubModelAnnotationId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      });
      const res = await GET(req);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.annotation.origin).toBe("model");
      expect(data.revisions.length).toBeGreaterThan(0);
    });
  });

  // ── 7. Phase 3a: Setup Operations Refusal Branches & Rules ─────
  describe("Phase 3a: Setup Operations POST /api/tagging Refusal Branches", () => {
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

    it.each(SETUP_OPS)("refuses unauthorized role 'annotator' on op '%s' with 403", async (op) => {
      const annotatorToken = roleTokens["annotator"];
      const req = new Request(`http://localhost:3600/api/tagging?op=${op}`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${annotatorToken}`,
        },
        body: JSON.stringify({ match_id: gclubMatchId }),
      });
      const res = await POST(req);
      expect(res.status).toBe(403);
      const data = await res.json();
      expect(data.error).toBe("forbidden");
      expect(data.error_ar).toBeDefined();
    });

    it("lineup.save returns 409 conflict on expected_version mismatch", async () => {
      const qaToken = roleTokens["qa_lead"];
      const req = new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${qaToken}`,
        },
        body: JSON.stringify({
          match_id: gclubMatchId,
          side: "own",
          expected_version: 999, // Intentional mismatch
          players: [{ shirt: 10, label: "Captain", player_key: "P10" }],
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toBe("conflict");
      expect(data.error_ar).toBeDefined();
    });

    it("sync.save returns 409 conflict on expected_version mismatch", async () => {
      const qaToken = roleTokens["qa_lead"];
      const req = new Request("http://localhost:3600/api/tagging?op=sync.save", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${qaToken}`,
        },
        body: JSON.stringify({
          match_id: gclubMatchId,
          expected_version: 999, // Intentional mismatch
          anchors: [{ period: 1, kind: "kickoff", video_ms: 1000, period_ms: 0 }],
        }),
      });
      const res = await POST(req);
      expect(res.status).toBe(409);
      const data = await res.json();
      expect(data.error).toBe("conflict");
      expect(data.error_ar).toBeDefined();
    });

    it("match.save detects duplicate match (409) and allows force: true override", async () => {
      const adminToken = roleTokens["admin"];

      // Create test teams
      const teamRes = await withTenant(pool, "GCLUB", (c) =>
        c.query(`INSERT INTO tg_team (club_id, code, name, name_ar)
                 VALUES ('GCLUB', 'DUP_T1_' || now(), 'Team 1', 'فريق 1'),
                        ('GCLUB', 'DUP_T2_' || now(), 'Team 2', 'فريق 2')
                 RETURNING id`)
      );
      const homeTeamId = teamRes.rows[0].id;
      const awayTeamId = teamRes.rows[1].id;

      // 1. Create a match
      const save1 = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${adminToken}` },
        body: JSON.stringify({
          code: `DUP_TEST_${Date.now()}`,
          match_date: "2026-11-25",
          home_team_id: homeTeamId,
          away_team_id: awayTeamId,
          competition: "Cup",
        }),
      }));
      expect(save1.status).toBe(200);
      const m1 = await save1.json();

      // 2. Try creating another match with same date and teams without force -> 409 duplicate
      const save2 = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${adminToken}` },
        body: JSON.stringify({
          code: `DUP_TEST_2_${Date.now()}`,
          match_date: "2026-11-25",
          home_team_id: homeTeamId,
          away_team_id: awayTeamId,
          competition: "Cup",
        }),
      }));
      expect(save2.status).toBe(409);
      const err2 = await save2.json();
      expect(err2.error).toBe("duplicate");
      expect(err2.conflict_match_id).toBe(m1.id);

      // 3. With force: true -> succeeds
      const save3 = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${adminToken}` },
        body: JSON.stringify({
          code: `DUP_TEST_3_${Date.now()}`,
          match_date: "2026-11-25",
          home_team_id: homeTeamId,
          away_team_id: awayTeamId,
          competition: "Cup",
          force: true,
        }),
      }));
      expect(save3.status).toBe(200);
    });

    it("lineup.save sets labels_dropped: true when opponent minors are present", async () => {
      const qaToken = roleTokens["qa_lead"];

      // 1. Mark opponent minors as present
      const minorsRes = await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: gclubMatchId,
          side: "opp",
          status: "present",
        }),
      }));
      expect(minorsRes.status).toBe(200);

      // 2. Save opponent lineup with names/labels
      const lineupRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: gclubMatchId,
          side: "opp",
          expected_version: 0,
          players: [
            { shirt: 7, label: "Minor Star", player_key: "OPP_7" },
            { shirt: 9, label: "Young Striker", player_key: "OPP_9" },
          ],
        }),
      }));
      expect(lineupRes.status).toBe(200);
      const lineupData = await lineupRes.json();
      expect(lineupData.labels_dropped).toBe(true);

      // 3. Verify in database that labels were masked
      const dbRows = await withTenant(pool, "GCLUB", async (c) =>
        c.query("SELECT shirt, label FROM tg_lineup WHERE match_id = $1 AND side = 'opp' ORDER BY shirt ASC", [gclubMatchId])
      );
      expect(dbRows.rows.length).toBe(2);
      expect(dbRows.rows[0].label).toBe("P7");
      expect(dbRows.rows[1].label).toBe("P9");
    });

    it("timeline.withdraw appends a withdrawal record and hides event from reads", async () => {
      const analystToken = roleTokens["analyst"];

      // 1. Add timeline event
      const addRes = await POST(new Request("http://localhost:3600/api/tagging?op=timeline.add", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
        body: JSON.stringify({
          match_id: gclubMatchId,
          event_code: "goal",
          period: 1,
          period_ms: 123000,
          video_ms: 183000,
          data: { scorer: 9 },
        }),
      }));
      expect(addRes.status).toBe(200);
      const addedItem = await addRes.json();
      expect(addedItem.id).toBeDefined();

      // 2. Read match and verify event is in timeline
      const matchBefore = await GET(new Request(`http://localhost:3600/api/tagging?op=match&id=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${analystToken}` },
      }));
      const matchBeforeData = await matchBefore.json();
      const foundInTimeline = matchBeforeData.timeline.find((t: any) => t.id === addedItem.id);
      expect(foundInTimeline).toBeDefined();

      // 3. Withdraw event
      const withdrawRes = await POST(new Request("http://localhost:3600/api/tagging?op=timeline.withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
        body: JSON.stringify({
          match_id: gclubMatchId,
          timeline_id: addedItem.id,
        }),
      }));
      expect(withdrawRes.status).toBe(200);
      const withdrawData = await withdrawRes.json();
      expect(withdrawData.ok).toBe(true);
      expect(withdrawData.withdrawn_id).toBe(addedItem.id);

      // 4. Read match again: event must be excluded from timeline
      const matchAfter = await GET(new Request(`http://localhost:3600/api/tagging?op=match&id=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${analystToken}` },
      }));
      const matchAfterData = await matchAfter.json();
      const foundAfter = matchAfterData.timeline.find((t: any) => t.id === addedItem.id);
      expect(foundAfter).toBeUndefined();
    });
  });

  // ── 8. Phase 3a: Complete HTTP Setup Flow ──────────────────────
  describe("Phase 3a: End-to-End Setup Ops HTTP Flow", () => {
    it("successfully runs team -> match -> lineup -> minors -> sync -> timeline -> direction", async () => {
      const qaToken = roleTokens["qa_lead"];

      // 1. team.add
      const teamRes = await POST(new Request("http://localhost:3600/api/tagging?op=team.add", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          code: `FLOW_TEAM_${Date.now()}`,
          name: "Flow Opponent FC",
          name_ar: "نادي تدفق الخصم",
        }),
      }));
      expect(teamRes.status).toBe(200);
      const team = await teamRes.json();
      expect(team.id).toBeDefined();

      // 2. match.save
      const matchRes = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          code: `FLOW_MATCH_${Date.now()}`,
          match_date: "2026-11-26",
          competition: "Flow Cup 2026",
          home_team_id: team.id,
          away_team_id: team.id,
        }),
      }));
      expect(matchRes.status).toBe(200);
      const flowMatch = await matchRes.json();
      expect(flowMatch.id).toBeDefined();

      // 3. lineup.save
      const lineupRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: flowMatch.id,
          side: "own",
          expected_version: 0,
          players: [
            { shirt: 1, label: "Keeper", player_key: "K1" },
            { shirt: 10, label: "Playmaker", player_key: "PM10" },
          ],
        }),
      }));
      expect(lineupRes.status).toBe(200);

      // 4. minors.set
      const minorsRes = await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: flowMatch.id,
          side: "own",
          status: "none",
        }),
      }));
      expect(minorsRes.status).toBe(200);

      // 5. sync.save
      const syncRes = await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: flowMatch.id,
          expected_version: 0,
          anchors: [
            { period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 },
            { period: 1, kind: "period_end", video_ms: 2710000, period_ms: 2700000 },
          ],
        }),
      }));
      expect(syncRes.status).toBe(200);

      // 6. timeline.add
      const timelineRes = await POST(new Request("http://localhost:3600/api/tagging?op=timeline.add", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: flowMatch.id,
          event_code: "kickoff",
          period: 1,
          period_ms: 0,
          video_ms: 10000,
        }),
      }));
      expect(timelineRes.status).toBe(200);

      // 7. direction.set
      const dirRes = await POST(new Request("http://localhost:3600/api/tagging?op=direction.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: flowMatch.id,
          period: 1,
          attack_dir: "left_to_right",
        }),
      }));
      expect(dirRes.status).toBe(200);

      // Verify complete match detail via GET
      const detailRes = await GET(new Request(`http://localhost:3600/api/tagging?op=match&id=${flowMatch.id}`, {
        headers: { Cookie: `mz_session=${qaToken}` },
      }));
      expect(detailRes.status).toBe(200);
      const detail = await detailRes.json();
      expect(detail.match.id).toBe(flowMatch.id);
      expect(detail.lineups.length).toBe(2);
      expect(detail.timeline.length).toBe(1);
      expect(detail.directions.length).toBe(1);
      expect(detail.sync.anchors.length).toBe(2);
    });
  });
});
