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
  let p3bMatchId: number;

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

    it("lineup.save minors rule: drops opponent labels for present, unknown, and undeclared; preserves for none and own-side", async () => {
      const qaToken = roleTokens["qa_lead"];

      // Setup a dedicated match for minors testing
      const newMatchRes = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          code: `MINORS_TEST_${Date.now()}`,
          match_date: "2026-11-25",
          competition: "Youth Cup",
          home_team_id: 1,
          away_team_id: 2,
          force: true,
        }),
      }));
      expect(newMatchRes.status).toBe(200);
      const testMatch = await newMatchRes.json();
      const mId = testMatch.id;

      // 1. State: Undeclared minors on opp -> labels dropped
      const undeclaredRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: mId,
          side: "opp",
          expected_version: 0,
          players: [{ shirt: 11, label: "Undeclared Opp Player", player_key: "OPP_11" }],
        }),
      }));
      expect(undeclaredRes.status).toBe(200);
      const undeclaredData = await undeclaredRes.json();
      expect(undeclaredData.labels_dropped).toBe(true);
      const undeclaredDb = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT label FROM tg_lineup WHERE match_id = $1 AND side = 'opp' AND shirt = 11", [mId])
      );
      expect(undeclaredDb.rows[0].label).toBe("P11");

      // 2. State: Opponent minors set to 'unknown' -> labels dropped
      await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ match_id: mId, side: "opp", status: "unknown" }),
      }));
      const unknownRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: mId,
          side: "opp",
          expected_version: 1,
          players: [{ shirt: 10, label: "Unknown Minors Star", player_key: "OPP_10" }],
        }),
      }));
      expect(unknownRes.status).toBe(200);
      const unknownData = await unknownRes.json();
      expect(unknownData.labels_dropped).toBe(true);
      const unknownDb = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT label FROM tg_lineup WHERE match_id = $1 AND side = 'opp' AND shirt = 10", [mId])
      );
      expect(unknownDb.rows[0].label).toBe("P10");

      // 3. State: Opponent minors set to 'present' -> labels dropped
      await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ match_id: mId, side: "opp", status: "present" }),
      }));
      const presentRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: mId,
          side: "opp",
          expected_version: 2,
          players: [{ shirt: 9, label: "Minor Striker", player_key: "OPP_9" }],
        }),
      }));
      expect(presentRes.status).toBe(200);
      const presentData = await presentRes.json();
      expect(presentData.labels_dropped).toBe(true);
      const presentDb = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT label FROM tg_lineup WHERE match_id = $1 AND side = 'opp' AND shirt = 9", [mId])
      );
      expect(presentDb.rows[0].label).toBe("P9");

      // 4. State: Opponent minors set to 'none' -> labels preserved (labels_dropped: false)
      await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ match_id: mId, side: "opp", status: "none" }),
      }));
      const noneRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: mId,
          side: "opp",
          expected_version: 3,
          players: [{ shirt: 8, label: "Senior Adult Pro", player_key: "OPP_8" }],
        }),
      }));
      expect(noneRes.status).toBe(200);
      const noneData = await noneRes.json();
      expect(noneData.labels_dropped).toBe(false);
      const noneDb = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT label FROM tg_lineup WHERE match_id = $1 AND side = 'opp' AND shirt = 8", [mId])
      );
      expect(noneDb.rows[0].label).toBe("Senior Adult Pro");

      // 5. Own-side lineup: labels always preserved regardless of minors
      const ownRes = await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: mId,
          side: "own",
          expected_version: 0,
          players: [{ shirt: 10, label: "Our Own Captain", player_key: "OWN_10" }],
        }),
      }));
      expect(ownRes.status).toBe(200);
      const ownData = await ownRes.json();
      expect(ownData.labels_dropped).toBe(false);
      const ownDb = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT label FROM tg_lineup WHERE match_id = $1 AND side = 'own' AND shirt = 10", [mId])
      );
      expect(ownDb.rows[0].label).toBe("Our Own Captain");
    });

    it("timeline.withdraw appends a withdrawal record; reads exclude BOTH rows while both remain in database", async () => {
      const analystToken = roleTokens["analyst"];

      // 1. Add timeline event E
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
      const eventEId = addedItem.id;
      expect(eventEId).toBeDefined();

      // 2. Read match and verify event E is in timeline
      const matchBefore = await GET(new Request(`http://localhost:3600/api/tagging?op=match&id=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${analystToken}` },
      }));
      const matchBeforeData = await matchBefore.json();
      const foundInTimeline = matchBeforeData.timeline.find((t: any) => t.id === eventEId);
      expect(foundInTimeline).toBeDefined();

      // 3. Withdraw event E
      const withdrawRes = await POST(new Request("http://localhost:3600/api/tagging?op=timeline.withdraw", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
        body: JSON.stringify({
          match_id: gclubMatchId,
          timeline_id: eventEId,
          reason: "VAR overturned goal",
        }),
      }));
      expect(withdrawRes.status).toBe(200);
      const withdrawData = await withdrawRes.json();
      expect(withdrawData.ok).toBe(true);
      expect(withdrawData.withdrawn_id).toBe(eventEId);
      const withdrawalRowId = withdrawData.withdrawal_row_id;
      expect(withdrawalRowId).toBeDefined();

      // 4. Prove both rows remain physically in PostgreSQL database
      const dbRows = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT id, withdrawn, data FROM tg_timeline WHERE id IN ($1, $2) ORDER BY id ASC", [
          eventEId,
          withdrawalRowId,
        ])
      );
      expect(dbRows.rows.length).toBe(2);
      expect(dbRows.rows[0].id).toBe(eventEId);
      expect(dbRows.rows[1].id).toBe(withdrawalRowId);
      expect(dbRows.rows[1].withdrawn).toBe(true);
      expect(dbRows.rows[1].data.withdrawn_id).toBe(eventEId);

      // 5. Read match via GET op=match&id=: BOTH event E and withdrawal row are excluded
      const matchAfter = await GET(new Request(`http://localhost:3600/api/tagging?op=match&id=${gclubMatchId}`, {
        headers: { Cookie: `mz_session=${analystToken}` },
      }));
      const matchAfterData = await matchAfter.json();
      const foundE = matchAfterData.timeline.find((t: any) => t.id === eventEId);
      const foundW = matchAfterData.timeline.find((t: any) => t.id === withdrawalRowId);
      expect(foundE).toBeUndefined();
      expect(foundW).toBeUndefined();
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

  // ── 9. Phase 3b: Pass Flow Operations (Pack §2.3, §4.1, TG-01, TG-06) ──
  describe("Phase 3b: Pass Flow Operations (Pack §2.3, §4.1, TG-01, TG-06)", () => {
    let p3bSyncSetId: number;
    let p3bMediaId: number;
    let p3bPassId: number;

    beforeAll(async () => {
      const qaToken = roleTokens["qa_lead"];
      const annotatorToken = roleTokens["annotator"];

      // Ensure a frozen taxonomy exists for non-trial passes
      await pool.query(`UPDATE taxonomy_version SET status = 'frozen', frozen_at = NOW() WHERE id = 1`);

      // 1. Create dedicated match for Phase 3b
      const matchRes = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          code: `P3B_MATCH_${Date.now()}`,
          match_date: `2026-12-${Math.floor(Math.random() * 20 + 1)}`,
          competition: "Phase 3b League",
          home_team_id: 1,
          away_team_id: 2,
          force: true,
        }),
      }));
      const mData = await matchRes.json();
      p3bMatchId = mData.id;

      // 2. Set minors for both sides (none)
      await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ match_id: p3bMatchId, side: "own", status: "none" }),
      }));
      await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ match_id: p3bMatchId, side: "opp", status: "none" }),
      }));

      // 3. Save lineups: own (starters 1, 10, sub 14) and opp (starter 9)
      await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: p3bMatchId,
          side: "own",
          expected_version: 0,
          players: [
            { shirt: 1, label: "Keeper", player_key: "OWN_1", starter: true },
            { shirt: 10, label: "Midfielder", player_key: "OWN_10", starter: true },
            { shirt: 14, label: "Substitute", player_key: "OWN_14", starter: false },
          ],
        }),
      }));
      await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: p3bMatchId,
          side: "opp",
          expected_version: 0,
          players: [{ shirt: 9, label: "Opp Striker", player_key: "OPP_9", starter: true }],
        }),
      }));

      // 4. Add media asset with duration 5,400,000 ms (90 mins)
      await withTenant(pool, "GCLUB", async (c) => {
        const rights = await c.query(
          `INSERT INTO rights_record (club_id, match_id, source, purpose)
           VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
          [p3bMatchId]
        );
        const media = await c.query(
          `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
           VALUES ('GCLUB', $1, 'original', 'p3b_match.mp4', $2, 5400000) RETURNING id`,
          [p3bMatchId, rights.rows[0].id]
        );
        p3bMediaId = media.rows[0].id;
      });

      // 5. Save sync set with period 1 kickoff at video_ms: 60000 (period_ms: 0)
      const syncRes = await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: p3bMatchId,
          expected_version: 0,
          anchors: [
            { period: 1, kind: "kickoff", video_ms: 60000, period_ms: 0 },
            { period: 1, kind: "period_end", video_ms: 2760000, period_ms: 2700000 },
          ],
        }),
      }));
      const sData = await syncRes.json();
      p3bSyncSetId = sData.sync_set_id;

      // Add a media exclusion window: [300000, 360000] (VAR review replay)
      await withTenant(pool, "GCLUB", async (c) => {
        await c.query(
          `INSERT INTO media_exclusion (club_id, sync_set_id, start_video_ms, end_video_ms, reason)
           VALUES ('GCLUB', $1, 300000, 360000, 'VAR delay')`,
          [p3bSyncSetId]
        );
      });

      // Add substitution to timeline at video_ms = 120000: player 10 off, player 14 on
      await POST(new Request("http://localhost:3600/api/tagging?op=timeline.add", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: p3bMatchId,
          event_code: "substitution",
          period: 1,
          period_ms: 60000,
          video_ms: 120000,
          data: { player_off: "OWN_10", player_on: "OWN_14" },
        }),
      }));
    });

    // ── 9.1 pass.open Precondition Chain Refusals ──────────────────
    describe("pass.open Precondition Chain (Pack §2.3)", () => {
      it("refuses unauthorized roles (403 forbidden)", async () => {
        const coachToken = roleTokens["coach"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${coachToken}` },
          body: JSON.stringify({ match_id: p3bMatchId, purpose: "primary" }),
        }));
        expect(res.status).toBe(403);
      });

      it("refuses if match is already signed (400 match_signed)", async () => {
        const qaToken = roleTokens["qa_lead"];
        // Create match and sign it off
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `SIGNED_MATCH_${Date.now()}`,
            match_date: "2026-11-20",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const signedMatch = await m.json();
        await withTenant(pool, "GCLUB", (c) =>
          c.query(
            `INSERT INTO match_signoff (club_id, match_id, action, signed_by)
             VALUES ('GCLUB', $1, 'sign', $2)`,
            [signedMatch.id, userIds["qa_lead"]]
          )
        );

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: signedMatch.id, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("match_signed");
      });

      it("refuses if taxonomy is not frozen and purpose is not trial (400 taxonomy_not_frozen)", async () => {
        const qaToken = roleTokens["qa_lead"];
        // Temporarily set all taxonomy versions to draft
        await pool.query(`UPDATE taxonomy_version SET status = 'draft'`);

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: p3bMatchId, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("taxonomy_not_frozen");

        // Restore taxonomy to frozen
        await pool.query(`UPDATE taxonomy_version SET status = 'frozen'`);
      });

      it("refuses if minors are undeclared for either side (400 minors_undeclared)", async () => {
        const qaToken = roleTokens["qa_lead"];
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `MINORS_MISSING_${Date.now()}`,
            match_date: "2026-11-20",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Declare only own side
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("minors_undeclared");
      });

      it("refuses if own lineup has not been saved (400 lineup_missing)", async () => {
        const qaToken = roleTokens["qa_lead"];
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `LINEUP_MISSING_${Date.now()}`,
            match_date: "2026-11-20",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Declare minors on both sides
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "opp", status: "none" }),
        }));

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("lineup_missing");
      });

      it("refuses if media asset is missing or external link (400 media_missing)", async () => {
        const qaToken = roleTokens["qa_lead"];
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `MEDIA_MISSING_${Date.now()}`,
            match_date: "2026-11-20",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Set minors and lineup
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "opp", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 1, label: "GK", player_key: "K_1" }],
          }),
        }));

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("media_missing");
      });

      it("refuses if first-half kickoff is unsynced (400 kickoff_unsynced)", async () => {
        const qaToken = roleTokens["qa_lead"];
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `KICKOFF_MISSING_${Date.now()}`,
            match_date: "2026-11-20",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Minors, lineup, media
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "opp", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 1, label: "GK", player_key: "K_1" }],
          }),
        }));
        await withTenant(pool, "GCLUB", async (c) => {
          const rights = await c.query(
            `INSERT INTO rights_record (club_id, match_id, source, purpose)
             VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
            [matchData.id]
          );
          await c.query(
            `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
             VALUES ('GCLUB', $1, 'original', 'm.mp4', $2, 5400000)`,
            [matchData.id, rights.rows[0].id]
          );
        });

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("kickoff_unsynced");
      });

      it("successfully opens pass and transitions match status to 'tagging'", async () => {
        const annotatorToken = roleTokens["annotator"];

        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({ match_id: p3bMatchId, purpose: "primary" }),
        }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.pass).toBeDefined();
        expect(data.pass.status).toBe("open");
        expect(data.pass.purpose).toBe("primary");
        p3bPassId = data.pass.id;

        // Check tg_match_status has 'tagging'
        const statusRows = await withTenant(pool, "GCLUB", (c) =>
          c.query(
            "SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1",
            [p3bMatchId]
          )
        );
        expect(statusRows.rows[0].status).toBe("tagging");
      });

      it("refuses if user already has an open pass on the match (400 user_has_open_pass)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({ match_id: p3bMatchId, purpose: "primary" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("user_has_open_pass");
      });

      it("refuses if user attempts to hold both primary and blind_second on same match", async () => {
        const annotatorToken = roleTokens["annotator"];
        // Annotator already has primary pass above
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({ match_id: p3bMatchId, purpose: "blind_second" }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("user_has_open_pass"); // blocked by open pass check first, or cannot_hold
      });
    });

    // ── 9.2 annotate Content Validations & Idempotency ──────────────
    describe("annotate Operations & Validation Rules (Pack §4.1, TG-06)", () => {
      let createdAnnotationId: number;

      it("refuses non-owner of the pass (403 forbidden)", async () => {
        const analystToken = roleTokens["analyst"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_forbidden_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 70000,
          }),
        }));
        expect(res.status).toBe(403);
      });

      it("refuses when capture time is after end of video (400 capture_after_video_end)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_video_end_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 6000000, // media duration is 5400000
            qualifiers: { outcome: "completed" },
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("capture_after_video_end");
      });

      it("refuses when inside an exclusion window (400 inside_exclusion)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_exclusion_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 320000, // inside [300000, 360000]
            qualifiers: { outcome: "completed" },
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("inside_exclusion");
      });

      it("refuses when player is not in lineup (400 player_not_in_lineup)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_lineup_fail_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 70000,
            shirt: 99, // shirt 99 not in lineup
            qualifiers: { outcome: "completed" },
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("player_not_in_lineup");
      });

      it("refuses when player is not on the pitch at that moment (400 player_not_on_pitch)", async () => {
        const annotatorToken = roleTokens["annotator"];
        // Player 10 was subbed OFF at video_ms: 120000. Try annotating at video_ms: 150000.
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_pitch_fail_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 150000,
            shirt: 10,
            qualifiers: { outcome: "completed" },
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("player_not_on_pitch");
      });

      it("refuses when required taxonomy fields are missing (400 missing_required_field)", async () => {
        const annotatorToken = roleTokens["annotator"];
        // term 'pass' requires 'outcome' per taxonomy-fields.json
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_missing_field_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 80000,
            shirt: 1, // starter keeper
            qualifiers: {}, // missing 'outcome'
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("missing_required_field");
      });

      it("successfully annotates and derives period_ms accurately", async () => {
        const annotatorToken = roleTokens["annotator"];
        const clientOpId = `op_valid_${Date.now()}`;

        // Kickoff anchor: video_ms: 60000, period_ms: 0.
        // Annotate at video_ms: 85000 -> period_ms should be 25000.
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 85000,
            shirt: 1,
            qualifiers: { outcome: "completed", height: "ground" },
            participants: { intended_recipient: "OWN_10" },
            x: 50.0,
            y: 50.0,
          }),
        }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.annotation_id).toBeDefined();
        expect(data.period_ms).toBe(25000); // 85000 - 60000
        expect(data.period).toBe(1);
        createdAnnotationId = data.annotation_id;
      });

      it("is idempotent on client_op_id (returns existing annotation with idempotent: true)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const clientOpId = `op_idempotent_${Date.now()}`;

        // First call
        const res1 = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 90000,
            shirt: 1,
            qualifiers: { outcome: "completed" },
            participants: { intended_recipient: "OWN_10" },
          }),
        }));
        expect(res1.status).toBe(200);
        const d1 = await res1.json();
        expect(d1.idempotent).toBeUndefined();

        // Second call with same client_op_id
        const res2 = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 90000,
            shirt: 1,
            qualifiers: { outcome: "completed" },
            participants: { intended_recipient: "OWN_10" },
          }),
        }));
        expect(res2.status).toBe(200);
        const d2 = await res2.json();
        expect(d2.idempotent).toBe(true);
        expect(d2.annotation_id).toBe(d1.annotation_id);

        // Verify only 1 record exists in DB
        const countRes = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT COUNT(*) AS c FROM annotation WHERE client_op_id = $1", [clientOpId])
        );
        expect(Number(countRes.rows[0].c)).toBe(1);
      });
    });

    // ── 9.3 revise Operations (TG-06) ──────────────────────────────
    describe("revise Operations (TG-06)", () => {
      let annToReviseId: number;

      beforeAll(async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: `op_for_revise_${Date.now()}`,
            term_code: "pass",
            side: "own",
            video_ms: 95000,
            shirt: 1,
            qualifiers: { outcome: "completed" },
            participants: { intended_recipient: "OWN_10" },
          }),
        }));
        const d = await res.json();
        annToReviseId = d.annotation_id;
      });

      it("refuses when expected_rev does not match latest revision (409 conflict)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            annotation_id: annToReviseId,
            expected_rev: 999, // stale rev
            reason: "Fixing coordinates",
          }),
        }));
        expect(res.status).toBe(409);
        const err = await res.json();
        expect(err.error).toBe("conflict");
      });

      it("refuses if reason is missing (400 invalid_request)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            annotation_id: annToReviseId,
            expected_rev: 1,
            // reason omitted
          }),
        }));
        expect(res.status).toBe(400);
      });

      it("refuses changing term_code (400 term_code_immutable)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            annotation_id: annToReviseId,
            expected_rev: 1,
            term_code: "shot", // trying to alter immutable term
            reason: "Changed mind from pass to shot",
          }),
        }));
        expect(res.status).toBe(400);
        const err = await res.json();
        expect(err.error).toBe("term_code_immutable");
      });

      it("successfully creates new revision (rev 2)", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            annotation_id: annToReviseId,
            expected_rev: 1,
            reason: "Adjusted coordinates",
            note: "Accurate position confirmed",
          }),
        }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.rev).toBe(2);
        expect(data.state).toBe("active");
      });

      it("successfully withdraws annotation via revise (state = 'withdrawn')", async () => {
        const annotatorToken = roleTokens["annotator"];
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            annotation_id: annToReviseId,
            expected_rev: 2,
            withdraw: true,
            reason: "Tagged in error",
          }),
        }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.rev).toBe(3);
        expect(data.state).toBe("withdrawn");
      });
    });

    // ── 9.4 coverage, submit, and abandon ──────────────────────────
    describe("coverage.declare, pass.submit, pass.abandon (TG-06)", () => {
      let subMatchId: number;
      let passForSubmitId: number;
      let passForAbandonId: number;

      beforeAll(async () => {
        const qaToken = roleTokens["qa_lead"];
        const analystToken = roleTokens["analyst"];

        // Create dedicated match for submission / abandonment test
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `COV_SUB_MATCH_${Date.now()}`,
            match_date: "2026-11-28",
            competition: "Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const mData = await m.json();
        subMatchId = mData.id;

        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: subMatchId, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: subMatchId, side: "opp", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: subMatchId,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 1, label: "GK", player_key: "K_1", starter: true }],
          }),
        }));
        await withTenant(pool, "GCLUB", async (c) => {
          const rights = await c.query(
            `INSERT INTO rights_record (club_id, match_id, source, purpose)
             VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
            [subMatchId]
          );
          await c.query(
            `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
             VALUES ('GCLUB', $1, 'original', 'cov_match.mp4', $2, 5400000)`,
            [subMatchId, rights.rows[0].id]
          );
        });
        await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: subMatchId,
            expected_version: 0,
            anchors: [{ period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 }],
          }),
        }));

        // Open two passes: one for submit, one for abandon
        const open1 = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: subMatchId, purpose: "primary" }),
        }));
        const d1 = await open1.json();
        passForSubmitId = d1.pass.id;

        const open2 = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ match_id: subMatchId, purpose: "blind_second" }),
        }));
        const d2 = await open2.json();
        passForAbandonId = d2.pass.id;
      });

      it("pass.abandon requires reason and transitions pass to 'abandoned'", async () => {
        const analystToken = roleTokens["analyst"];

        // Missing reason -> 400
        const noReason = await POST(new Request("http://localhost:3600/api/tagging?op=pass.abandon", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ pass_id: passForAbandonId }),
        }));
        expect(noReason.status).toBe(400);

        // With reason -> 200
        const res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.abandon", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ pass_id: passForAbandonId, reason: "Corrupted audio stream" }),
        }));
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.status).toBe("abandoned");
      });

      it("coverage.declare records coverage and pass.submit succeeds, transitioning match to 'in_review'", async () => {
        const qaToken = roleTokens["qa_lead"];

        // 1. Declare coverage
        const covRes = await POST(new Request("http://localhost:3600/api/tagging?op=coverage.declare", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            pass_id: passForSubmitId,
            side: "own",
            period: 1,
            term_codes: ["pass", "shot"],
          }),
        }));
        expect(covRes.status).toBe(200);

        // 2. Submit pass (passForAbandonId was abandoned above, so this is the last open pass)
        const subRes = await POST(new Request("http://localhost:3600/api/tagging?op=pass.submit", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ pass_id: passForSubmitId }),
        }));
        expect(subRes.status).toBe(200);
        const subData = await subRes.json();
        expect(subData.status).toBe("submitted");

        // 3. Verify match status is now 'in_review' because no other open pass remains
        const statusRows = await withTenant(pool, "GCLUB", (c) =>
          c.query(
            "SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1",
            [subMatchId]
          )
        );
        expect(statusRows.rows[0].status).toBe("in_review");
      });

      it("match lifecycle: two open passes, first submit keeps status tagging, second submit writes in_review", async () => {
        const qaToken = roleTokens["qa_lead"];
        const analystToken = roleTokens["analyst"];

        // Create match with two passes
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `TWO_PASSES_${Date.now()}`,
            match_date: "2026-11-29",
            competition: "Dual Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Minors, lineup, media, sync
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "opp", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 1, label: "GK", player_key: "K_1", starter: true }],
          }),
        }));
        await withTenant(pool, "GCLUB", async (c) => {
          const rights = await c.query(
            `INSERT INTO rights_record (club_id, match_id, source, purpose)
             VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
            [matchData.id]
          );
          await c.query(
            `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
             VALUES ('GCLUB', $1, 'original', 'two_pass.mp4', $2, 5400000)`,
            [matchData.id, rights.rows[0].id]
          );
        });
        await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            expected_version: 0,
            anchors: [{ period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 }],
          }),
        }));

        // Open pass 1 (primary, qa_lead)
        const p1Res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
        }));
        const p1 = (await p1Res.json()).pass;

        // Open pass 2 (blind_second, analyst)
        const p2Res = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ match_id: matchData.id, purpose: "blind_second" }),
        }));
        const p2 = (await p2Res.json()).pass;

        // Match status is 'tagging'
        const st1 = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1", [matchData.id])
        );
        expect(st1.rows[0].status).toBe("tagging");

        // Declare coverage on both
        await POST(new Request("http://localhost:3600/api/tagging?op=coverage.declare", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ pass_id: p1.id, side: "own", period: 1, term_codes: ["pass"] }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=coverage.declare", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ pass_id: p2.id, side: "own", period: 1, term_codes: ["pass"] }),
        }));

        // Submit Pass 1: pass 2 is still open, so match status MUST REMAIN 'tagging'
        const sub1 = await POST(new Request("http://localhost:3600/api/tagging?op=pass.submit", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ pass_id: p1.id }),
        }));
        expect(sub1.status).toBe(200);
        const st2 = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1", [matchData.id])
        );
        expect(st2.rows[0].status).toBe("tagging"); // still tagging!

        // Submit Pass 2: no other open pass remains, so match status transitions to 'in_review'
        const sub2 = await POST(new Request("http://localhost:3600/api/tagging?op=pass.submit", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
          body: JSON.stringify({ pass_id: p2.id }),
        }));
        expect(sub2.status).toBe(200);
        const st3 = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1", [matchData.id])
        );
        expect(st3.rows[0].status).toBe("in_review"); // now in_review!
      });
    });

    // ── 9.5 Complete Phase 3b End-to-End HTTP Flow ─────────────────
    describe("Phase 3b: Complete HTTP Flow", () => {
      it("executes: pass.open -> annotate twice (idempotent) -> revise -> withdraw -> coverage -> submit", async () => {
        const qaToken = roleTokens["qa_lead"];

        // 1. Create fresh match
        const mRes = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `E2E_3B_${Date.now()}`,
            match_date: "2026-11-28",
            competition: "E2E Trophy",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const e2eMatch = await mRes.json();

        // 2. Set minors both sides
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: e2eMatch.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: e2eMatch.id, side: "opp", status: "none" }),
        }));

        // 3. Save lineups
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: e2eMatch.id,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 10, label: "Captain", player_key: "CAPT_10", starter: true }],
          }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: e2eMatch.id,
            side: "opp",
            expected_version: 0,
            players: [{ shirt: 9, label: "Opp 9", player_key: "OPP_9", starter: true }],
          }),
        }));

        // 4. Attach media asset
        await withTenant(pool, "GCLUB", async (c) => {
          const rights = await c.query(
            `INSERT INTO rights_record (club_id, match_id, source, purpose)
             VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
            [e2eMatch.id]
          );
          await c.query(
            `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
             VALUES ('GCLUB', $1, 'original', 'e2e.mp4', $2, 5400000)`,
            [e2eMatch.id, rights.rows[0].id]
          );
        });

        // 5. Sync kickoff anchor
        await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: e2eMatch.id,
            expected_version: 0,
            anchors: [{ period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 }],
          }),
        }));

        // Step 1: pass.open
        const openRes = await POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: e2eMatch.id, purpose: "primary" }),
        }));
        expect(openRes.status).toBe(200);
        const { pass } = await openRes.json();

        // Step 2: annotate first time
        const clientOpId = `flow_op_${Date.now()}`;
        const annRes1 = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            pass_id: pass.id,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 25000,
            shirt: 10,
            qualifiers: { outcome: "completed", height: "ground" },
            participants: { intended_recipient: "CAPT_10" },
          }),
        }));
        expect(annRes1.status).toBe(200);
        const ann1 = await annRes1.json();
        expect(ann1.annotation_id).toBeDefined();

        // Step 3: annotate second time with same client_op_id (idempotency check)
        const annRes2 = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            pass_id: pass.id,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 25000,
            shirt: 10,
            qualifiers: { outcome: "completed", height: "ground" },
            participants: { intended_recipient: "CAPT_10" },
          }),
        }));
        expect(annRes2.status).toBe(200);
        const ann2 = await annRes2.json();
        expect(ann2.idempotent).toBe(true);
        expect(ann2.annotation_id).toBe(ann1.annotation_id);

        // Step 4: revise
        const revRes = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            annotation_id: ann1.annotation_id,
            expected_rev: 1,
            reason: "Updated outcome details",
            note: "Key pass in build-up",
          }),
        }));
        expect(revRes.status).toBe(200);
        const revData = await revRes.json();
        expect(revData.rev).toBe(2);

        // Step 5: withdraw revision
        const withRes = await POST(new Request("http://localhost:3600/api/tagging?op=revise", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            annotation_id: ann1.annotation_id,
            expected_rev: 2,
            withdraw: true,
            reason: "Overturned by lead review",
          }),
        }));
        expect(withRes.status).toBe(200);
        const withData = await withRes.json();
        expect(withData.state).toBe("withdrawn");

        // Step 6: coverage.declare
        const covRes = await POST(new Request("http://localhost:3600/api/tagging?op=coverage.declare", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            pass_id: pass.id,
            side: "own",
            period: 1,
            term_codes: ["pass"],
          }),
        }));
        expect(covRes.status).toBe(200);

        // Step 7: pass.submit
        const subRes = await POST(new Request("http://localhost:3600/api/tagging?op=pass.submit", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ pass_id: pass.id }),
        }));
        expect(subRes.status).toBe(200);
        const subData = await subRes.json();
        expect(subData.status).toBe("submitted");
      });
    });

    // ── 9.6 Concurrency under Parallel Requests (Promise.all) ──────
    describe("Concurrency under Parallel Requests (Promise.all)", () => {
      it("two simultaneous pass.open by same user on one match -> exactly one succeeds", async () => {
        const qaToken = roleTokens["qa_lead"];
        // Create dedicated match
        const m = await POST(new Request("http://localhost:3600/api/tagging?op=match.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            code: `CONCUR_OPEN_${Date.now()}`,
            match_date: "2026-11-30",
            competition: "Concur Cup",
            home_team_id: 1,
            away_team_id: 2,
            force: true,
          }),
        }));
        const matchData = await m.json();

        // Minors, lineup, media, sync
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "own", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=minors.set", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({ match_id: matchData.id, side: "opp", status: "none" }),
        }));
        await POST(new Request("http://localhost:3600/api/tagging?op=lineup.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            side: "own",
            expected_version: 0,
            players: [{ shirt: 1, label: "GK", player_key: "K_1", starter: true }],
          }),
        }));
        await withTenant(pool, "GCLUB", async (c) => {
          const rights = await c.query(
            `INSERT INTO rights_record (club_id, match_id, source, purpose)
             VALUES ('GCLUB', $1, 'match_feed', 'analysis') RETURNING id`,
            [matchData.id]
          );
          await c.query(
            `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms)
             VALUES ('GCLUB', $1, 'original', 'concur.mp4', $2, 5400000)`,
            [matchData.id, rights.rows[0].id]
          );
        });
        await POST(new Request("http://localhost:3600/api/tagging?op=sync.save", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
          body: JSON.stringify({
            match_id: matchData.id,
            expected_version: 0,
            anchors: [{ period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 }],
          }),
        }));

        // Fire two simultaneous pass.open requests for same user
        const [resA, resB] = await Promise.all([
          POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
            body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
          })),
          POST(new Request("http://localhost:3600/api/tagging?op=pass.open", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
            body: JSON.stringify({ match_id: matchData.id, purpose: "primary" }),
          })),
        ]);

        const statuses = [resA.status, resB.status].sort();
        expect(statuses).toEqual([200, 400]);

        const failRes = resA.status === 400 ? resA : resB;
        const failData = await failRes.json();
        expect(failData.error).toBe("user_has_open_pass");

        // Verify database has exactly 1 open pass for this user
        const dbPasses = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT id FROM tagging_pass WHERE match_id = $1 AND user_id = $2 AND status = 'open'", [
            matchData.id,
            userIds["qa_lead"],
          ])
        );
        expect(dbPasses.rows.length).toBe(1);
      });

      it("two simultaneous revise with same expected_rev -> exactly one succeeds, other 409", async () => {
        const annotatorToken = roleTokens["annotator"];
        // Create an annotation on p3bPassId
        const clientOpId = `concur_rev_${Date.now()}`;
        const annRes = await POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
          method: "POST",
          headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
          body: JSON.stringify({
            pass_id: p3bPassId,
            client_op_id: clientOpId,
            term_code: "pass",
            side: "own",
            video_ms: 80000,
            shirt: 1,
            qualifiers: { outcome: "completed" },
            participants: { intended_recipient: "OWN_10" },
          }),
        }));
        const annData = await annRes.json();
        const annId = annData.annotation_id;

        // Fire two simultaneous revise requests with expected_rev: 1
        const [revA, revB] = await Promise.all([
          POST(new Request("http://localhost:3600/api/tagging?op=revise", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
            body: JSON.stringify({
              annotation_id: annId,
              expected_rev: 1,
              reason: "Concurrent revise A",
              note: "Note A",
            }),
          })),
          POST(new Request("http://localhost:3600/api/tagging?op=revise", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
            body: JSON.stringify({
              annotation_id: annId,
              expected_rev: 1,
              reason: "Concurrent revise B",
              note: "Note B",
            }),
          })),
        ]);

        const statuses = [revA.status, revB.status].sort();
        expect(statuses).toEqual([200, 409]);

        const failRes = revA.status === 409 ? revA : revB;
        const failData = await failRes.json();
        expect(failData.error).toBe("conflict");
      });

      it("two annotate with same client_op_id -> one row in DB, both 200", async () => {
        const annotatorToken = roleTokens["annotator"];
        const sharedClientOpId = `concur_ann_idempotent_${Date.now()}`;

        // Fire two simultaneous annotate requests with same client_op_id
        const [annA, annB] = await Promise.all([
          POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
            body: JSON.stringify({
              pass_id: p3bPassId,
              client_op_id: sharedClientOpId,
              term_code: "pass",
              side: "own",
              video_ms: 82000,
              shirt: 1,
              qualifiers: { outcome: "completed" },
              participants: { intended_recipient: "OWN_10" },
            }),
          })),
          POST(new Request("http://localhost:3600/api/tagging?op=annotate", {
            method: "POST",
            headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
            body: JSON.stringify({
              pass_id: p3bPassId,
              client_op_id: sharedClientOpId,
              term_code: "pass",
              side: "own",
              video_ms: 82000,
              shirt: 1,
              qualifiers: { outcome: "completed" },
              participants: { intended_recipient: "OWN_10" },
            }),
          })),
        ]);

        expect(annA.status).toBe(200);
        expect(annB.status).toBe(200);

        const dataA = await annA.json();
        const dataB = await annB.json();
        expect(dataA.annotation_id).toBe(dataB.annotation_id);

        // Exactly one row in annotation table
        const countRes = await withTenant(pool, "GCLUB", (c) =>
          c.query("SELECT COUNT(*) AS c FROM annotation WHERE client_op_id = $1", [sharedClientOpId])
        );
        expect(Number(countRes.rows[0].c)).toBe(1);
      });
    });
  });

  // ── 10. Phase 3c: Admin Operations (Pack Table 4.1) ─────────────
  describe("Phase 3c: Admin Operations (template.save, taxonomy.freeze, invite, assign, unassign, profile.note)", () => {
    it("template.save enforces qa_lead role, expected_rev conflict, term validation, and appends version", async () => {
      const qaToken = roleTokens["qa_lead"];
      const analystToken = roleTokens["analyst"];

      // 1. Role refusal: analyst -> 403
      const ref403 = await POST(new Request("http://localhost:3600/api/tagging?op=template.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
        body: JSON.stringify({ expected_rev: 0, layout_json: { terms: ["pass"] } }),
      }));
      expect(ref403.status).toBe(403);

      // 2. Invalid term code in layout JSON -> 400 invalid_term_code
      const badTermRes = await POST(new Request("http://localhost:3600/api/tagging?op=template.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          expected_rev: 0,
          name: `BAD_TEMPLATE_${Date.now()}`,
          layout_json: { terms: ["pass", "invented_fake_term"] },
        }),
      }));
      expect(badTermRes.status).toBe(400);
      const badData = await badTermRes.json();
      expect(badData.error).toBe("invalid_term_code");

      // 3. Valid initial save (expected_rev: 0)
      const saveRes1 = await POST(new Request("http://localhost:3600/api/tagging?op=template.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          name: `ADMIN_TEMPLATE_${Date.now()}`,
          expected_rev: 0,
          layout_json: { sections: [{ name: "Passing", terms: ["pass", "take_on"] }] },
        }),
      }));
      expect(saveRes1.status).toBe(200);
      const d1 = await saveRes1.json();
      expect(d1.version).toBe(1);
      const templateId = d1.tag_template_id;

      // 4. Stale rev conflict (expected_rev: 0 when current is 1) -> 409
      const confRes = await POST(new Request("http://localhost:3600/api/tagging?op=template.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          tag_template_id: templateId,
          expected_rev: 0,
          layout_json: { terms: ["pass"] },
        }),
      }));
      expect(confRes.status).toBe(409);
      const confData = await confRes.json();
      expect(confData.error).toBe("conflict");

      // 5. Valid second revision (expected_rev: 1) -> 200, version 2
      const saveRes2 = await POST(new Request("http://localhost:3600/api/tagging?op=template.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          tag_template_id: templateId,
          expected_rev: 1,
          layout_json: { sections: [{ name: "Attacking", terms: ["pass", "shot"] }] },
        }),
      }));
      expect(saveRes2.status).toBe(200);
      const d2 = await saveRes2.json();
      expect(d2.version).toBe(2);
    });

    it("taxonomy.freeze enforces qa_lead, freezes draft version, and rejects already frozen", async () => {
      const qaToken = roleTokens["qa_lead"];
      const coachToken = roleTokens["coach"];

      // 1. Role refusal: coach -> 403
      const ref403 = await POST(new Request("http://localhost:3600/api/tagging?op=taxonomy.freeze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${coachToken}` },
        body: JSON.stringify({}),
      }));
      expect(ref403.status).toBe(403);

      // 2. Create a new draft taxonomy version in DB to freeze
      const draftRes = await pool.query(
        "INSERT INTO taxonomy_version (version, status) VALUES ($1, 'draft') RETURNING id",
        [`mz-test-draft-${Date.now()}`]
      );
      const draftId = draftRes.rows[0].id;

      // 3. Freeze draft version
      const freezeRes = await POST(new Request("http://localhost:3600/api/tagging?op=taxonomy.freeze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ version_id: draftId }),
      }));
      expect(freezeRes.status).toBe(200);
      const fData = await freezeRes.json();
      expect(fData.status).toBe("frozen");
      expect(fData.frozen_at).toBeDefined();

      // 4. Freezing already frozen version returns 400 already_frozen
      const freezeAgain = await POST(new Request("http://localhost:3600/api/tagging?op=taxonomy.freeze", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ version_id: draftId }),
      }));
      expect(freezeAgain.status).toBe(400);
      const errAgain = await freezeAgain.json();
      expect(errAgain.error).toBe("already_frozen");

      // Clean up test version so it does not affect other runs
      await pool.query("DELETE FROM taxonomy_version WHERE id = $1", [draftId]);
    });

    it("invite enforces qa_lead/admin, stores SHA-256 hash, and returns token once without logging", async () => {
      const qaToken = roleTokens["qa_lead"];
      const adminToken = roleTokens["admin"];
      const annotatorToken = roleTokens["annotator"];

      // 1. Role refusal: annotator -> 403
      const ref403 = await POST(new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${annotatorToken}` },
        body: JSON.stringify({ email: "new@test.com", role: "annotator" }),
      }));
      expect(ref403.status).toBe(403);

      // 2. Valid invite by qa_lead
      const inviteEmail = `newtagger_${Date.now()}@mezzala.test`;
      const invRes = await POST(new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ email: inviteEmail, role: "annotator" }),
      }));
      expect(invRes.status).toBe(200);
      const invData = await invRes.json();
      expect(invData.token).toBeDefined();
      expect(invData.token.length).toBe(64); // 32 bytes hex

      // 3. Verify in DB: raw token is NEVER stored; SHA-256 hash is stored
      const rawToken = invData.token;
      const expectedHash = createHash("sha256").update(rawToken).digest("hex");
      const dbInvite = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT token_hash FROM tg_invite WHERE id = $1", [invData.id])
      );
      expect(dbInvite.rows[0].token_hash).toBe(expectedHash);
      expect(dbInvite.rows[0].token_hash).not.toBe(rawToken);

      // 4. Admin also allowed
      const invResAdmin = await POST(new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${adminToken}` },
        body: JSON.stringify({ email: `admintagger_${Date.now()}@mezzala.test`, role: "analyst" }),
      }));
      expect(invResAdmin.status).toBe(200);
    });

    it("assign and unassign: qa_lead only, records workload hours, removes row on unassign", async () => {
      const qaToken = roleTokens["qa_lead"];
      const analystToken = roleTokens["analyst"];
      const annotatorId = userIds["annotator"];

      // 1. Role refusal: analyst -> 403
      const ref403 = await POST(new Request("http://localhost:3600/api/tagging?op=assign", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${analystToken}` },
        body: JSON.stringify({ match_id: p3bMatchId, user_id: annotatorId }),
      }));
      expect(ref403.status).toBe(403);

      // 2. Valid assign: records decimal workload hours (store.ts:706)
      const assignRes = await POST(new Request("http://localhost:3600/api/tagging?op=assign", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({
          match_id: p3bMatchId,
          user_id: annotatorId,
          role: "annotator",
          workload_hours: 4.50,
          due_date: "2026-12-05",
        }),
      }));
      expect(assignRes.status).toBe(200);
      const aData = await assignRes.json();
      expect(aData.id).toBeDefined();
      expect(aData.workload_hours).toBe(4.50);

      // 3. Verify in database
      const dbRow = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT workload_hours FROM tg_assignment WHERE id = $1", [aData.id])
      );
      expect(Number(dbRow.rows[0].workload_hours)).toBe(4.50);

      // 4. unassign: qa_lead only
      const unassignRes = await POST(new Request("http://localhost:3600/api/tagging?op=unassign", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ assignment_id: aData.id }),
      }));
      expect(unassignRes.status).toBe(200);
      const unData = await unassignRes.json();
      expect(unData.unassigned).toBe(true);

      // 5. Verify row was deleted (tg_assignment is mutable, not append-only)
      const dbAfter = await withTenant(pool, "GCLUB", (c) =>
        c.query("SELECT id FROM tg_assignment WHERE id = $1", [aData.id])
      );
      expect(dbAfter.rows.length).toBe(0);
    });

    it("profile.note: qa_lead only, sets note on tagger profile", async () => {
      const qaToken = roleTokens["qa_lead"];
      const coachToken = roleTokens["coach"];
      const annotatorId = userIds["annotator"];

      // 1. Role refusal: coach -> 403
      const ref403 = await POST(new Request("http://localhost:3600/api/tagging?op=profile.note", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${coachToken}` },
        body: JSON.stringify({ user_id: annotatorId, note: "Forbidden note" }),
      }));
      expect(ref403.status).toBe(403);

      // 2. Valid profile note by qa_lead
      const noteText = "Top performer on defensive transition tagging.";
      const noteRes = await POST(new Request("http://localhost:3600/api/tagging?op=profile.note", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${qaToken}` },
        body: JSON.stringify({ user_id: annotatorId, note: noteText }),
      }));
      expect(noteRes.status).toBe(200);
      const noteData = await noteRes.json();
      expect(noteData.notes).toBe(noteText);

      // 3. Verify in tagger_profile table
      const dbProfile = await pool.query("SELECT notes FROM tagger_profile WHERE user_id = $1", [annotatorId]);
      expect(dbProfile.rows[0].notes).toBe(noteText);
    });
  });
});

