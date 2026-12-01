// apps/web/tests/qa-review-ops.test.ts
/**
 * Vitest Test Suite for Phase 4b-1: /api/qa POST decide, correct, rule, tolerance_set
 *
 * Verifies Pack Table 4.2 roles, "Review rules (server-side)", "State machines", "Corrections":
 * - Every role x POST op cell (allowed vs 403)
 * - bulk parameter refused with 400 bulk_ai_only
 * - Self-review refused (403 self_review)
 * - Blind-tagger on match refused (403 blind_reviewer_forbidden)
 * - Stale revision refused (409 stale_revision)
 * - Human-only annotations enforced (400 human_only)
 * - Cross-tenant resource refused (404 not_found)
 * - correct: invalid content -> 422 invalid_content with problems; missing reason -> 400; term_code change -> 400
 * - escalate/uncertain creates open adjudication; rule transitions open -> resolved in place (409 if already resolved)
 * - tolerance_set: bounds > 0 enforced (400 invalid_bounds), append-only latest wins
 * - Two simultaneous decide calls on one revision serialize cleanly and append both qa_decision rows
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { POST } from "../app/api/qa/route.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";

const POST_OP_ROLES: Record<"decide" | "correct" | "rule" | "tolerance_set", Role[]> = {
  decide: ["annotator", "qa_lead", "analyst"],
  correct: ["annotator", "qa_lead", "analyst"],
  rule: ["qa_lead"],
  tolerance_set: ["qa_lead"],
};

describe("Phase 4b-1: /api/qa POST decide, correct, rule, tolerance_set", () => {
  const roleTokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};

  let matchId: number;
  let passId: number;
  let blindPassId: number;
  let annId: number;
  let rev1Id: number;
  let modelAnnId: number;
  let modelRevId: number;
  let test000RevId: number;

  beforeAll(async () => {
    for (const role of ROLES) {
      const email =
        role === "annotator"
          ? "annotator1@mezzala.test"
          : role === "qa_lead"
          ? "qalead@mezzala.test"
          : `${role}@mezzala.test`;
      const res = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
      if (res.rows[0]) {
        userIds[role] = res.rows[0].id;
        const rawToken = randomBytes(32).toString("hex");
        const tokenHash = createHash("sha256").update(rawToken).digest("hex");
        await pool.query(
          `INSERT INTO sessions (token_hash, user_id, expires_at)
           VALUES ($1, $2, NOW() + interval '7 days')`,
          [tokenHash, res.rows[0].id]
        );
        roleTokens[role] = rawToken;
      }
    }

    await withTenant(pool, "GCLUB", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'QA_4B1_MATCH', '2026-11-27', 'QA 4b1 Cup') RETURNING id`
      );
      matchId = m.rows[0].id;

      const rr = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [matchId]
      );
      await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'm.mp4', 'GCLUB/1/1/original.mp4', 100, 'abc', 60000, 'completed', $2)`,
        [matchId, rr.rows[0].id]
      );
      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
         VALUES ('GCLUB', $1, 'own', 1, 10, 'Ten', 'OWN_10', true)`,
        [matchId]
      );
      const ss = await c.query(
        `INSERT INTO sync_set (club_id, match_id, version) VALUES ('GCLUB', $1, 1) RETURNING id`,
        [matchId]
      );
      await c.query(
        `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
         VALUES ('GCLUB', $1, 1, 'kickoff', 1000, 0)`,
        [ss.rows[0].id]
      );

      // Primary pass by annotator
      const p1 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
         VALUES ('GCLUB', $1, $2, 'primary', 'submitted') RETURNING id`,
        [matchId, userIds["annotator"]]
      );
      passId = p1.rows[0].id;

      // Blind pass held by td (used to test blind-reviewer refusal)
      const p2 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open') RETURNING id`,
        [matchId, userIds["td"]]
      );
      blindPassId = p2.rows[0].id;

      // Human annotation authored by annotator
      const a = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_4B1_HUMAN_1', $3) RETURNING id`,
        [matchId, passId, userIds["annotator"]]
      );
      annId = a.rows[0].id;
      const r1 = await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'pass', 'own', 10000, 9000, 'active', '{"outcome":"completed"}', '{"intended_recipient":"OWN_10"}', $2) RETURNING id`,
        [annId, userIds["annotator"]]
      );
      rev1Id = r1.rows[0].id;

      // Model-origin annotation (must be refused in 4b-1)
      const ma = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'model', 'QA_4B1_MODEL_1', $3) RETURNING id`,
        [matchId, passId, userIds["annotator"]]
      );
      modelAnnId = ma.rows[0].id;
      const mr = await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'pass', 'own', 12000, 11000, 'active', '{"outcome":"completed"}', '{"intended_recipient":"OWN_10"}', $2) RETURNING id`,
        [modelAnnId, userIds["annotator"]]
      );
      modelRevId = mr.rows[0].id;
    });

    await withTenant(pool, "TEST-000", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'QA_4B1_TEST000', '2026-11-27', 'Iso Cup') RETURNING id`
      );
      const p = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
         VALUES ('TEST-000', $1, $2, 'primary', 'submitted') RETURNING id`,
        [m.rows[0].id, userIds["annotator"]]
      );
      const a = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('TEST-000', $1, $2, 'event', 'human', 'QA_4B1_T0', $3) RETURNING id`,
        [m.rows[0].id, p.rows[0].id, userIds["annotator"]]
      );
      const r = await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, created_by)
         VALUES ('TEST-000', $1, 1, 'pass', 'own', 5000, 'active', $2) RETURNING id`,
        [a.rows[0].id, userIds["annotator"]]
      );
      test000RevId = r.rows[0].id;
    });
  });

  afterAll(async () => {
    if (process.env.DATABASE_URL_OWNER) {
      const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
      try {
        await owner.query("SET session_replication_role = replica;");
        await owner.query("DELETE FROM qa_decision");
        await owner.query("DELETE FROM adjudication");
        await owner.query("DELETE FROM qa_tolerance");
        await owner.query("DELETE FROM annotation_revision");
        await owner.query("DELETE FROM annotation");
        await owner.query("DELETE FROM tagging_pass");
        await owner.query("DELETE FROM sync_anchor");
        await owner.query("DELETE FROM sync_set");
        await owner.query("DELETE FROM tg_lineup");
        await owner.query("DELETE FROM media_asset");
        await owner.query("DELETE FROM rights_record");
        await owner.query("DELETE FROM tg_match");
        await owner.query("DELETE FROM audit_log");
        await owner.query("DELETE FROM sessions");
        await owner.query("SET session_replication_role = DEFAULT;");
      } finally {
        await owner.end().catch(() => {});
      }
    }
  });

  function postQa(role: Role, op: string, body: any) {
    return POST(
      new Request("http://localhost:3601/api/qa", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: process.env.WEB_ORIGIN || "http://localhost:3601",
          Cookie: `mz_session=${roleTokens[role]}`,
        },
        body: JSON.stringify({ op, ...body }),
      })
    );
  }

  describe("1. Role x POST Op Matrix (Table 4.2)", () => {
    for (const op of ["decide", "correct", "rule", "tolerance_set"] as const) {
      for (const role of ROLES) {
        const allowed = POST_OP_ROLES[op].includes(role);
        it(`POST /api/qa op=${op} as role=${role} -> ${allowed ? "not 403 (role allowed)" : "403 forbidden"}`, async () => {
          const payload =
            op === "decide"
              ? { revision_id: 999999, decision: "accept" }
              : op === "correct"
              ? { revision_id: 999999, reason: "check" }
              : op === "rule"
              ? { adjudication_id: 999999, ruling: "check" }
              : { time_ms: 2000, dist_m: 4 };
          const res = await postQa(role, op, payload);
          if (allowed) {
            expect(res.status).not.toBe(403);
          } else {
            expect(res.status).toBe(403);
            expect((await res.json()).error).toBe("forbidden");
          }
        });
      }
    }
  });

  describe("2. Refusals: bulk, self-review, blind-tagger, human-only, cross-tenant, bounds", () => {
    it("refuses bulk parameter with 400 bulk_ai_only", async () => {
      const res = await postQa("qa_lead", "decide", {
        revision_id: rev1Id,
        decision: "accept",
        bulk: true,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe("bulk_ai_only");
    });

    it("refuses self-review on decide and correct (403 self_review)", async () => {
      // annotator authored rev1Id
      const dRes = await postQa("annotator", "decide", { revision_id: rev1Id, decision: "accept" });
      expect(dRes.status).toBe(403);
      expect((await dRes.json()).error).toBe("self_review");

      const cRes = await postQa("annotator", "correct", { revision_id: rev1Id, reason: "fix" });
      expect(cRes.status).toBe(403);
      expect((await cRes.json()).error).toBe("self_review");
    });

    it("refuses blind-pass holder on match (403 blind_reviewer_forbidden)", async () => {
      // Make analyst hold a blind pass on matchId temporarily, or check with another match where analyst is blind
      let bmId = 0;
      let bRevId = 0;
      await withTenant(pool, "GCLUB", async (c) => {
        const m = await c.query(
          `INSERT INTO tg_match (club_id, code, match_date, competition)
           VALUES ('GCLUB', 'QA_4B1_BLIND', '2026-11-27', 'Blind') RETURNING id`
        );
        bmId = m.rows[0].id;
        const p1 = await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
           VALUES ('GCLUB', $1, $2, 'primary', 'submitted') RETURNING id`,
          [bmId, userIds["annotator"]]
        );
        await c.query(
          `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
           VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open')`,
          [bmId, userIds["analyst"]]
        );
        const a = await c.query(
          `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
           VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_4B1_BLIND_ANN', $3) RETURNING id`,
          [bmId, p1.rows[0].id, userIds["annotator"]]
        );
        const r = await c.query(
          `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, created_by)
           VALUES ('GCLUB', $1, 1, 'pass', 'own', 5000, 'active', $2) RETURNING id`,
          [a.rows[0].id, userIds["annotator"]]
        );
        bRevId = r.rows[0].id;
      });

      const res = await postQa("analyst", "decide", { revision_id: bRevId, decision: "accept" });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe("blind_reviewer_forbidden");
    });

    it("refuses model-origin annotation (400 human_only) and cross-tenant revision (404 not_found)", async () => {
      const mRes = await postQa("qa_lead", "decide", { revision_id: modelRevId, decision: "accept" });
      expect(mRes.status).toBe(400);
      expect((await mRes.json()).error).toBe("human_only");

      const ctRes = await postQa("qa_lead", "decide", { revision_id: test000RevId, decision: "accept" });
      expect(ctRes.status).toBe(404);
      expect((await ctRes.json()).error).toBe("not_found");
    });

    it("tolerance_set validates bounds > 0 (400 invalid_bounds) and appends row", async () => {
      const bad1 = await postQa("qa_lead", "tolerance_set", { time_ms: 0, dist_m: 3 });
      expect(bad1.status).toBe(400);
      expect((await bad1.json()).error).toBe("invalid_bounds");

      const bad2 = await postQa("qa_lead", "tolerance_set", { time_ms: 1500, dist_m: -1 });
      expect(bad2.status).toBe(400);

      const ok = await postQa("qa_lead", "tolerance_set", { time_ms: 2000, dist_m: 3.5 });
      expect(ok.status).toBe(200);
      expect((await ok.json()).tolerance.time_ms).toBe(2000);
    });
  });

  describe("3. Lifecycle: decide, escalate -> rule, correct -> 422/409, simultaneous decide", () => {
    it("escalate creates open adjudication; rule resolves it in place; second rule returns 409", async () => {
      const esc = await postQa("qa_lead", "decide", {
        revision_id: rev1Id,
        decision: "escalate",
        reason_code: "borderline_pass",
        question: "Was pass completed?",
      });
      expect(esc.status).toBe(200);
      const escData = await esc.json();
      expect(escData.adjudication.status).toBe("open");

      const adjId = escData.adjudication.id;
      const r1 = await postQa("qa_lead", "rule", {
        adjudication_id: adjId,
        ruling: "Confirmed completed pass",
        make_rule: true,
      });
      expect(r1.status).toBe(200);
      expect((await r1.json()).adjudication.status).toBe("resolved");

      const r2 = await postQa("qa_lead", "rule", {
        adjudication_id: adjId,
        ruling: "Duplicate ruling",
      });
      expect(r2.status).toBe(409);
      expect((await r2.json()).error).toBe("already_resolved");
    });

    it("correct enforces reason, immutable term_code, 422 invalid_content, writes rev+1, and renders rev1 stale (409)", async () => {
      const noReason = await postQa("qa_lead", "correct", { revision_id: rev1Id, reason: "" });
      expect(noReason.status).toBe(400);

      const changeTerm = await postQa("qa_lead", "correct", {
        revision_id: rev1Id,
        reason: "try change term",
        term_code: "shot",
      });
      expect(changeTerm.status).toBe(400);
      expect((await changeTerm.json()).error).toBe("term_code_immutable");

      // video_ms > 60000 (video end) -> 422 invalid_content with problems
      const badContent = await postQa("qa_lead", "correct", {
        revision_id: rev1Id,
        reason: "bad time",
        video_ms: 999999,
      });
      expect(badContent.status).toBe(422);
      const badData = await badContent.json();
      expect(badData.error).toBe("invalid_content");
      expect(Array.isArray(badData.problems)).toBe(true);
      expect(badData.problems[0].code).toBe("capture_after_video_end");

      // Valid correction -> writes rev 2
      const ok = await postQa("qa_lead", "correct", {
        revision_id: rev1Id,
        reason: "Adjusted timestamp by 500ms",
        video_ms: 10500,
      });
      expect(ok.status).toBe(200);
      const okData = await ok.json();
      expect(okData.revision.rev).toBe(2);
      expect(okData.decision.decision).toBe("correct");
      expect(okData.decision.corrected_revision_id).toBe(okData.revision.id);

      // Now rev1Id is stale -> decide on rev1Id returns 409 stale_revision
      const stale = await postQa("analyst", "decide", { revision_id: rev1Id, decision: "accept" });
      expect(stale.status).toBe(409);
      expect((await stale.json()).error).toBe("stale_revision");

      // Two simultaneous decides on the latest revision (rev 2, authored by qa_lead) by analyst serialize cleanly and both append
      const rev2Id = okData.revision.id;
      const [d1, d2] = await Promise.all([
        postQa("analyst", "decide", { revision_id: rev2Id, decision: "accept" }),
        postQa("analyst", "decide", { revision_id: rev2Id, decision: "accept" }),
      ]);
      expect(d1.status).toBe(200);
      expect(d2.status).toBe(200);
      const decRows = await withTenant(pool, "GCLUB", (c) =>
        c.query(`SELECT id FROM qa_decision WHERE revision_id = $1 AND club_id = 'GCLUB'`, [rev2Id])
      );
      expect(decRows.rows.length).toBe(2);
    });
  });
});
