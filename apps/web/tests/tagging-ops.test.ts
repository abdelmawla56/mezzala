// apps/web/tests/tagging-ops.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET } from "../app/api/tagging/route.ts";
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
      await pool.query("DELETE FROM sessions WHERE token_hash = $1", [tokenHash]);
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
      expect(annData.every((a: any) => a.annotation_author_id === userIds["annotator"])).toBe(true);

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
});
