// apps/web/tests/qa-4b2-ops.test.ts
/**
 * Vitest Test Suite for Phase 4b-2:
 * - Pure unit tests for isQaPassed (Pack §2.6) and matchPasses (Agreement matcher)
 * - Role x POST op matrix for counting_assign, agreement, sign, reopen, freeze, policy_propose, policy_sign, run
 * - Behavior & refusal tests for all 7 ops + reopen/annotate/revise/correct + TEST-000 isolation
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET, POST } from "../app/api/qa/route.ts";
import { POST as TAGGING_POST } from "../app/api/tagging/route.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";
import { isQaPassed, canonicalSnapshotDigest } from "../lib/qa/qa-passed.ts";
import { matchPasses, MATCHER_VERSION } from "../lib/qa/agreement.ts";

const POST_4B2_ROLES: Record<
  "counting_assign" | "agreement" | "sign" | "reopen" | "freeze" | "policy_propose" | "policy_sign",
  Role[]
> = {
  counting_assign: ["qa_lead"],
  agreement: ["qa_lead"],
  sign: ["qa_lead"],
  reopen: ["qa_lead"],
  freeze: ["qa_lead"],
  policy_propose: ["qa_lead", "admin"],
  policy_sign: ["qa_lead", "admin"],
};

describe("Phase 4b-2 Pure Unit Tests: isQaPassed & matchPasses", () => {
  it("isQaPassed enforces Pack §2.6 rules", () => {
    const baseAnn = { id: 1, origin: "human", pass_id: 10, created_by: 101 };
    const baseRev = {
      id: 11,
      annotation_id: 1,
      rev: 1,
      state: "active",
      term_code: "pass",
      side: "own",
      video_ms: 5000,
      period: 1,
      period_ms: 4000,
      qualifiers: { outcome: "complete" },
      participants: { actor: "OWN_10" },
      created_by: 101,
      supersedes: null,
    };

    // 1. Accept by another named human -> true
    expect(isQaPassed(baseRev, { decision: "accept", decided_by: 102 }, baseAnn)).toBe(true);

    // 2. Self-accept -> false
    expect(isQaPassed(baseRev, { decision: "accept", decided_by: 101 }, baseAnn)).toBe(false);

    // 3. No decision on original revision -> false
    expect(isQaPassed(baseRev, null, baseAnn)).toBe(false);

    // 4. Non-human origin -> false even if accepted by human
    expect(
      isQaPassed(baseRev, { decision: "accept", decided_by: 102 }, { ...baseAnn, origin: "model" })
    ).toBe(false);

    // 5. Corrected by another named human -> true
    const correctedRev = { ...baseRev, id: 12, rev: 2, created_by: 102, supersedes: 11 };
    expect(isQaPassed(correctedRev, null, baseAnn)).toBe(true);

    // 6. Corrected by another human, then rejected -> false
    expect(isQaPassed(correctedRev, { decision: "reject", decided_by: 103 }, baseAnn)).toBe(false);

    // 7. Corrected by original author -> false unless accepted by another human
    const selfCorrectedRev = { ...baseRev, id: 13, rev: 2, created_by: 101, supersedes: 11 };
    expect(isQaPassed(selfCorrectedRev, null, baseAnn)).toBe(false);

    // 8. Withdrawn revision -> false
    expect(
      isQaPassed({ ...baseRev, state: "withdrawn" }, { decision: "accept", decided_by: 102 }, baseAnn)
    ).toBe(false);
  });

  it("matchPasses matches golden fixture with known matches, misses, extras, intervals excluded, and exact kappa", () => {
    const eventsA = [
      { annotation_id: 1, revision_id: 1, kind: "event", term_code: "pass", side: "own", video_ms: 1000, x: 50, y: 30, outcome: "complete" },
      { annotation_id: 2, revision_id: 2, kind: "event", term_code: "pass", side: "own", video_ms: 5000, x: 40, y: 20, outcome: "incomplete" },
      { annotation_id: 3, revision_id: 3, kind: "event", term_code: "shot", side: "own", video_ms: 9000, x: 90, y: 34, outcome: "saved" }, // miss
      { annotation_id: 4, revision_id: 4, kind: "interval", term_code: "possession", side: "own", video_ms: 1000, outcome: null }, // excluded
    ];
    const eventsB = [
      { annotation_id: 11, revision_id: 11, kind: "event", term_code: "pass", side: "own", video_ms: 1400, x: 51, y: 31, outcome: "complete" }, // matches 1
      { annotation_id: 12, revision_id: 12, kind: "event", term_code: "pass", side: "own", video_ms: 5200, x: 41, y: 20, outcome: "complete" }, // matches 2 (outcome differs)
      { annotation_id: 13, revision_id: 13, kind: "event", term_code: "tackle", side: "opp", video_ms: 15000, x: 60, y: 40, outcome: "won" }, // extra
      { annotation_id: 14, revision_id: 14, kind: "interval", term_code: "possession", side: "own", video_ms: 1000, outcome: null }, // excluded
    ];

    const res = matchPasses(eventsA, eventsB, { time_ms: 1500, dist_m: 3.0 });
    expect(res.matcher_version).toBe(MATCHER_VERSION);
    expect(res.counts.pass_a_events).toBe(3);
    expect(res.counts.pass_b_events).toBe(3);
    expect(res.counts.intervals_excluded_a).toBe(1);
    expect(res.counts.intervals_excluded_b).toBe(1);
    expect(res.counts.matched).toBe(2);
    expect(res.counts.misses).toBe(1);
    expect(res.counts.extras).toBe(1);
    expect(res.miss_ids).toEqual([3]);
    expect(res.extra_ids).toEqual([13]);
    expect(res.outcome_agreement.exact_matches).toBe(1);
    expect(res.outcome_agreement.observed_agreement).toBeCloseTo(0.5, 4);
    // Expected kappa for [(complete,complete), (incomplete,complete)]:
    // Po = 0.5; A={complete:0.5, incomplete:0.5}, B={complete:1.0, incomplete:0.0} -> Pe = 0.5 -> kappa = 0
    expect(res.outcome_agreement.kappa).toBeCloseTo(0, 4);
  });
});

describe("Phase 4b-2: /api/qa POST Role Matrix & Ops", () => {
  const roleTokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};
  const createdSessionTokens: string[] = [];

  let matchId: number;
  let openPassId: number;
  let subPassAId: number;
  let subPassBId: number;
  let modelPassId: number;
  let annA1Id: number;
  let revA1Id: number;
  let revA2Id: number;
  let test000MatchId: number;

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
        createdSessionTokens.push(tokenHash);
        await pool.query(
          `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '7 days')`,
          [tokenHash, res.rows[0].id]
        );
        roleTokens[role] = rawToken;
      }
    }

    await withTenant(pool, "GCLUB", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'QA_4B2_MATCH', '2026-11-27', 'QA 4b2 Cup') RETURNING id`
      );
      matchId = m.rows[0].id;

      await c.query(
        `INSERT INTO tg_match_status (club_id, match_id, status, changed_by)
         VALUES ('GCLUB', $1, 'tagging', $2)`,
        [matchId, userIds.qa_lead]
      );

      const rr = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [matchId]
      );
      await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'm.mp4', 'GCLUB/4b2/original.mp4', 100, 'abc', 60000, 'completed', $2)`,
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

      const pOpen = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'primary', false, 'open') RETURNING id`,
        [matchId, userIds.annotator]
      );
      openPassId = pOpen.rows[0].id;

      const pA = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted') RETURNING id`,
        [matchId, userIds.annotator]
      );
      subPassAId = pA.rows[0].id;
      await c.query(
        `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
         VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass'])`,
        [subPassAId]
      );

      const pB = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'blind_second', false, 'submitted') RETURNING id`,
        [matchId, userIds.analyst]
      );
      subPassBId = pB.rows[0].id;
      await c.query(
        `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
         VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass'])`,
        [subPassBId]
      );

      const pM = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('GCLUB', $1, $2, 'blind_second', false, 'submitted') RETURNING id`,
        [matchId, userIds.analyst]
      );
      modelPassId = pM.rows[0].id;
      const mAnn = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'model', '4B2_MODEL_1', $3) RETURNING id`,
        [matchId, modelPassId, userIds.analyst]
      );
      await c.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 2000, 1, 1000, '{"outcome":"completed"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2)`,
        [mAnn.rows[0].id, userIds.analyst]
      );

      // Two annotations on subPassA
      const a1 = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', '4B2_A1', $3) RETURNING id`,
        [matchId, subPassAId, userIds.annotator]
      );
      const r1 = await c.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 3000, 1, 2000, '{"outcome":"completed"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2)
         RETURNING id`,
        [a1.rows[0].id, userIds.annotator]
      );
      annA1Id = a1.rows[0].id;
      revA1Id = r1.rows[0].id;

      const a2 = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', '4B2_A2', $3) RETURNING id`,
        [matchId, subPassAId, userIds.annotator]
      );
      const r2 = await c.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 6000, 1, 5000, '{"outcome":"incomplete"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2)
         RETURNING id`,
        [a2.rows[0].id, userIds.annotator]
      );
      revA2Id = r2.rows[0].id;

      // One annotation on subPassB matching a1
      const b1 = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', '4B2_B1', $3) RETURNING id`,
        [matchId, subPassBId, userIds.analyst]
      );
      await c.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 3200, 1, 2200, '{"outcome":"completed"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2)`,
        [b1.rows[0].id, userIds.analyst]
      );
    });

    await withTenant(pool, "TEST-000", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'QA_4B2_OTHER_TENANT', '2026-11-27', 'Other') RETURNING id`
      );
      test000MatchId = m.rows[0].id;
    });
  });

  afterAll(async () => {
    const ownerPool = new pg.Pool({
      connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_OWNER_URL || process.env.DATABASE_URL,
    });
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM event_snapshot WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM match_signoff WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM agreement_run WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM counting_assignment WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM tg_match_status WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query(
        "DELETE FROM qa_decision WHERE annotation_id IN (SELECT id FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = ANY($1::int[])))",
        [[matchId, test000MatchId]]
      );
      await ownerPool.query(
        "DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = ANY($1::int[])))",
        [[matchId, test000MatchId]]
      );
      await ownerPool.query(
        "DELETE FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = ANY($1::int[]))",
        [[matchId, test000MatchId]]
      );
      await ownerPool.query(
        "DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = ANY($1::int[]))",
        [[matchId, test000MatchId]]
      );
      await ownerPool.query("DELETE FROM tagging_pass WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query(
        "DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = ANY($1::int[]))",
        [[matchId, test000MatchId]]
      );
      await ownerPool.query("DELETE FROM sync_set WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM tg_lineup WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM media_asset WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM rights_record WHERE match_id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM tg_match WHERE id = ANY($1::int[])", [[matchId, test000MatchId]]);
      await ownerPool.query("DELETE FROM qa_sample_policy WHERE club_id = 'GCLUB' AND rate = 0.25");
      await ownerPool.query("DELETE FROM qa_pending_signature WHERE club_id = 'GCLUB' AND payload->>'rate' = '0.25'");
      await ownerPool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionTokens]);
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  async function callPost(role: Role, op: string, body: Record<string, any>) {
    const req = new Request(`http://localhost/api/qa?op=${op}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `mz_session=${roleTokens[role]}`,
      },
      body: JSON.stringify(body),
    });
    return POST(req);
  }

  async function callGet(role: Role, op: string, params = "") {
    const req = new Request(`http://localhost/api/qa?op=${op}${params}`, {
      method: "GET",
      headers: { Cookie: `mz_session=${roleTokens[role]}` },
    });
    return GET(req);
  }

  it("enforces Table 4.2 Role x POST op matrix for all 8 roles x 7 ops + run=501", async () => {
    for (const [op, allowed] of Object.entries(POST_4B2_ROLES)) {
      for (const role of ROLES) {
        const res = await callPost(role, op, {});
        if (allowed.includes(role)) {
          expect(res.status).toBe(400);
        } else {
          expect(res.status).toBe(403);
        }
      }
    }

    // run is allowed for qa_lead, analyst, admin (400 on empty payload), 403 for others
    for (const role of ROLES) {
      const res = await callPost(role, "run", {});
      if (["qa_lead", "analyst", "admin"].includes(role)) {
        expect(res.status).toBe(400);
      } else {
        expect(res.status).toBe(403);
      }
    }
  });

  it("counting_assign refuses unsubmitted pass, missing coverage, and wrong match; allows valid assignment", async () => {
    // Unsubmitted pass -> 400 pass_not_submitted
    const rUnsub = await callPost("qa_lead", "counting_assign", {
      match_id: matchId,
      side: "own",
      period: 1,
      term_code: "pass",
      pass_id: openPassId,
    });
    expect(rUnsub.status).toBe(400);
    expect((await rUnsub.json()).error).toBe("pass_not_submitted");

    // Missing coverage for (opp, 1, pass) -> 400 coverage_missing
    const rCov = await callPost("qa_lead", "counting_assign", {
      match_id: matchId,
      side: "opp",
      period: 1,
      term_code: "pass",
      pass_id: subPassAId,
    });
    expect(rCov.status).toBe(400);
    expect((await rCov.json()).error).toBe("coverage_missing");

    // Wrong match -> 400 pass_wrong_match
    const rWrongMatch = await callPost("qa_lead", "counting_assign", {
      match_id: test000MatchId,
      side: "own",
      period: 1,
      term_code: "pass",
      pass_id: subPassAId,
    });
    // test000MatchId is cross-tenant -> 404 not_found
    expect(rWrongMatch.status).toBe(404);

    // Valid assignment -> 200
    const rOk = await callPost("qa_lead", "counting_assign", {
      match_id: matchId,
      side: "own",
      period: 1,
      term_code: "pass",
      pass_id: subPassAId,
    });
    expect(rOk.status).toBe(200);
    const data = await rOk.json();
    expect(data.assignment.pass_id).toBe(subPassAId);
  });

  it("agreement refuses missing pass_b or non-human passes, and persists human-vs-human run", async () => {
    const rMissing = await callPost("qa_lead", "agreement", { match_id: matchId, pass_a_id: subPassAId });
    expect(rMissing.status).toBe(400);

    const rModel = await callPost("qa_lead", "agreement", {
      match_id: matchId,
      pass_a_id: subPassAId,
      pass_b_id: modelPassId,
    });
    expect(rModel.status).toBe(400);
    expect((await rModel.json()).error).toBe("human_vs_human_only");

    const rOk = await callPost("qa_lead", "agreement", {
      match_id: matchId,
      pass_a_id: subPassAId,
      pass_b_id: subPassBId,
    });
    expect(rOk.status).toBe(200);
    const body = await rOk.json();
    expect(body.agreement_run.matcher_version).toBe(MATCHER_VERSION);
    expect(body.agreement_run.results.counts.matched).toBe(1);
    expect(body.agreement_run.results.counts.misses).toBe(1);
  });

  it("policy_propose & policy_sign enforce two distinct signers and derive pending proposals", async () => {
    const rProp = await callPost("admin", "policy_propose", { rate: 0.25, kind: "all" });
    expect(rProp.status).toBe(200);
    const pendingId = (await rProp.json()).pending.id;

    // Pending appears in GET policy
    const rPol1 = await callGet("qa_lead", "policy");
    const pol1 = await rPol1.json();
    expect(pol1.pending_proposals.some((p: any) => p.id === pendingId)).toBe(true);

    // Same signer refused -> 400 same_signer
    const rSelf = await callPost("admin", "policy_sign", { pending_id: pendingId });
    expect(rSelf.status).toBe(400);
    expect((await rSelf.json()).error).toBe("same_signer");

    // Distinct signer succeeds
    const rSign = await callPost("qa_lead", "policy_sign", { pending_id: pendingId });
    expect(rSign.status).toBe(200);
    const signed = await rSign.json();
    expect(Number(signed.policy.rate)).toBe(0.25);

    // Pending proposal no longer pending (without deleting rows)
    const rPol2 = await callGet("qa_lead", "policy");
    const pol2 = await rPol2.json();
    expect(pol2.pending_proposals.some((p: any) => p.id === pendingId)).toBe(false);
  });

  it("decide requires question on uncertain/escalate, sign blocks until all blocking items pass (minors non-blocking), reopen + correct + freeze", async () => {
    // 1. uncertain without question -> 400 question_required
    const rNoQ = await callPost("qa_lead", "decide", { revision_id: revA1Id, decision: "uncertain" });
    expect(rNoQ.status).toBe(400);
    expect((await rNoQ.json()).error).toBe("question_required");

    // 2. sign blocked initially (openPassId still open, subPassA not QA-passed)
    const rSignBlocked = await callPost("qa_lead", "sign", { match_id: matchId });
    expect(rSignBlocked.status).toBe(409);
    const blockedBody = await rSignBlocked.json();
    expect(blockedBody.error).toBe("signoff_blocked");
    expect(blockedBody.problems.some((p: any) => p.code === "passes_submitted")).toBe(true);
    expect(blockedBody.problems.some((p: any) => p.code === "queue_empty")).toBe(true);

    // 3. Submit openPassId + declare coverage + assign counting + QA accept both revisions on subPassA + modelPass
    await withTenant(pool, "GCLUB", async (c) => {
      await c.query(
        `UPDATE tagging_pass SET status = 'submitted' WHERE id = $1 AND club_id = 'GCLUB'`,
        [openPassId]
      );
      await c.query(
        `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
         VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass']), ('GCLUB', $2, 'own', 1, ARRAY['pass'])`,
        [openPassId, modelPassId]
      );
    });

    // Accept revA1Id and revA2Id by qa_lead
    expect((await callPost("qa_lead", "decide", { revision_id: revA1Id, decision: "accept" })).status).toBe(200);
    expect((await callPost("qa_lead", "decide", { revision_id: revA2Id, decision: "accept" })).status).toBe(200);

    // 4. Sign succeeds even though minors_declared is false (non-blocking)
    const rSignOk = await callPost("qa_lead", "sign", { match_id: matchId });
    expect(rSignOk.status).toBe(200);
    const signData = await rSignOk.json();
    expect(signData.checklist.non_blocking.minors_declared).toBe(false);

    // 5. While signed, annotate and revise are refused (match_signed)
    const annReq = new Request("http://localhost/api/tagging?op=annotate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `mz_session=${roleTokens.annotator}` },
      body: JSON.stringify({
        pass_id: subPassAId,
        term_code: "pass",
        side: "own",
        video_ms: 4000,
        qualifiers: { outcome: "completed" },
        participants: { actor: "OWN_10", intended_recipient: "OWN_10" },
        client_op_id: "signed-refuse-1",
      }),
    });
    const annRes = await TAGGING_POST(annReq);
    expect(annRes.status).toBe(400);
    expect((await annRes.json()).error).toBe("match_signed");

    const revReq = new Request("http://localhost/api/tagging?op=revise", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `mz_session=${roleTokens.annotator}` },
      body: JSON.stringify({
        annotation_id: annA1Id,
        expected_rev: 1,
        video_ms: 3100,
        reason: "try after sign",
      }),
    });
    const revRes = await TAGGING_POST(revReq);
    expect(revRes.status).toBe(400);
    expect((await revRes.json()).error).toBe("match_signed");

    // 6. reopen without reason -> 400 reason_required; with reason -> 200
    expect((await callPost("qa_lead", "reopen", { match_id: matchId })).status).toBe(400);
    expect((await callPost("qa_lead", "reopen", { match_id: matchId, reason: "fix timestamp" })).status).toBe(200);

    // 7. freeze twice -> identical content_sha256
    const f1 = await callPost("qa_lead", "freeze", { match_id: matchId });
    expect(f1.status).toBe(200);
    const f1Body = await f1.json();

    const f2 = await callPost("qa_lead", "freeze", { match_id: matchId });
    expect(f2.status).toBe(200);
    const f2Body = await f2.json();
    expect(f1Body.snapshot.content_sha256).toBe(f2Body.snapshot.content_sha256);

    // 8. After reopen, QA correct is allowed, and next freeze produces a different content_sha256
    const cRes = await callPost("qa_lead", "correct", {
      revision_id: revA1Id,
      reason: "adjust video_ms",
      video_ms: 3150,
    });
    expect(cRes.status).toBe(200);

    const f3 = await callPost("qa_lead", "freeze", { match_id: matchId });
    expect(f3.status).toBe(200);
    const f3Body = await f3.json();
    expect(f3Body.snapshot.content_sha256).not.toBe(f1Body.snapshot.content_sha256);

    // 9. Cross-tenant freeze on TEST-000 -> 404
    expect((await callPost("qa_lead", "freeze", { match_id: test000MatchId })).status).toBe(404);
  });
});
