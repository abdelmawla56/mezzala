import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { annotate, getMatchDetail, submitPass } from "../lib/tagging/store";
import { postQaCountingAssign, postQaDecide, postQaCorrect } from "../lib/qa/store";
import { GET as TAGGING_GET } from "../app/api/tagging/route";

const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 4 });

describe("Round 1b Cluster C: Integrity hardening", () => {
  let annotatorId: number;
  let analystId: number;
  let qaLeadId: number;
  let annotatorToken: string;
  let annotatorHash: string;
  const createdMatchIds: number[] = [];

  beforeAll(async () => {
    const uAnn = await ownerPool.query(`SELECT id FROM users WHERE email = 'annotator1@mezzala.test'`);
    const uAna = await ownerPool.query(`SELECT id FROM users WHERE email = 'analyst@mezzala.test'`);
    const uQa = await ownerPool.query(`SELECT id FROM users WHERE email = 'qalead@mezzala.test'`);
    annotatorId = uAnn.rows[0].id;
    analystId = uAna.rows[0].id;
    qaLeadId = uQa.rows[0].id;

    annotatorToken = randomBytes(32).toString("hex");
    annotatorHash = createHash("sha256").update(annotatorToken).digest("hex");
    await ownerPool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
      [annotatorHash, annotatorId]
    );
  });

  afterAll(async () => {
    const c = await ownerPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = 'replica'");
      if (createdMatchIds.length > 0) {
        await c.query(`DELETE FROM qa_decision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = ANY($1::int[]))`, [createdMatchIds]);
        await c.query(`DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = ANY($1::int[]))`, [createdMatchIds]);
        await c.query(`DELETE FROM annotation WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM counting_assignment WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = ANY($1::int[]))`, [createdMatchIds]);
        await c.query(`DELETE FROM tagging_pass WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM media_exclusion WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = ANY($1::int[]))`, [createdMatchIds]);
        await c.query(`DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = ANY($1::int[]))`, [createdMatchIds]);
        await c.query(`DELETE FROM sync_set WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM tg_lineup WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM match_signoff WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM tg_match_status WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM media_asset WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM rights_record WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await c.query(`DELETE FROM tg_match WHERE id = ANY($1::int[])`, [createdMatchIds]);
      }
      await c.query(`DELETE FROM audit_log WHERE action IN ('PASS_SUBMIT', 'ANNOTATE', 'QA_COUNTING_ASSIGN', 'QA_DECIDE', 'QA_CORRECT')`);
      await c.query(`DELETE FROM sessions WHERE token_hash = $1`, [annotatorHash]);
      await c.query("COMMIT");
    } finally {
      c.release();
      await ownerPool.end();
    }
  });

  async function setupMatch(code: string) {
    const m = await ownerPool.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition) VALUES ('GCLUB', $1, '2026-12-01', 'Cup') RETURNING id`,
      [code]
    );
    const matchId = m.rows[0].id;
    createdMatchIds.push(matchId);

    await ownerPool.query(
      `INSERT INTO tg_match_status (club_id, match_id, status, changed_by) VALUES ('GCLUB', $1, 'tagging', $2)`,
      [matchId, qaLeadId]
    );
    const rr = await ownerPool.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
      [matchId]
    );
    const ma = await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'm.mp4', $2, 100, 'abc', 120000, 'completed', $3) RETURNING id`,
      [matchId, `GCLUB/${matchId}/m.mp4`, rr.rows[0].id]
    );
    await ownerPool.query(
      `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
       VALUES ('GCLUB', $1, 'own', 1, 10, 'Ten', 'OWN_10', true)`,
      [matchId]
    );
    const ss = await ownerPool.query(
      `INSERT INTO sync_set (club_id, match_id, version) VALUES ('GCLUB', $1, 1) RETURNING id`,
      [matchId]
    );
    await ownerPool.query(
      `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
       VALUES ('GCLUB', $1, 1, 'kickoff', 1000, 0), ('GCLUB', $1, 2, 'kickoff', 60000, 0)`,
      [ss.rows[0].id]
    );
    return { matchId, rightsId: rr.rows[0].id, assetId: ma.rows[0].id, syncSetId: ss.rows[0].id };
  }

  it("C2: concurrent submitPass of last two open passes serializes and writes in_review exactly once", async () => {
    const { matchId } = await setupMatch("R1B_C2_CONCURRENT");
    const p1 = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'primary', false, 'open') RETURNING id`,
      [matchId, annotatorId]
    );
    const p2 = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'primary', false, 'open') RETURNING id`,
      [matchId, analystId]
    );
    await ownerPool.query(
      `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes) VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass']), ('GCLUB', $2, 'own', 1, ARRAY['pass'])`,
      [p1.rows[0].id, p2.rows[0].id]
    );

    const [r1, r2] = await Promise.all([
      submitPass("GCLUB", annotatorId, "annotator", { pass_id: p1.rows[0].id }),
      submitPass("GCLUB", analystId, "analyst", { pass_id: p2.rows[0].id }),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);

    const statuses = await ownerPool.query(
      `SELECT status FROM tg_match_status WHERE match_id = $1 AND status = 'in_review'`,
      [matchId]
    );
    expect(statuses.rows).toHaveLength(1);
  });

  it("C3: once match is signed, counting_assign, decide, and correct are refused with match_signed", async () => {
    const { matchId } = await setupMatch("R1B_C3_SIGNED");
    const p = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted') RETURNING id`,
      [matchId, annotatorId]
    );
    const passId = p.rows[0].id;
    await ownerPool.query(
      `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes) VALUES ('GCLUB', $1, 'own', 1, ARRAY['pass'])`,
      [passId]
    );
    const a = await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by) VALUES ('GCLUB', $1, $2, 'event', 'human', 'R1B_C3_A1', $3) RETURNING id`,
      [matchId, passId, annotatorId]
    );
    const r = await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
       VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 5000, 1, 4000, '{"outcome":"completed"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2) RETURNING id`,
      [a.rows[0].id, annotatorId]
    );
    const revId = r.rows[0].id;

    // Sign the match directly
    await ownerPool.query(
      `INSERT INTO match_signoff (club_id, match_id, action, scope, signed_by) VALUES ('GCLUB', $1, 'sign', 'all', $2)`,
      [matchId, qaLeadId]
    );

    const assignRes = await postQaCountingAssign("GCLUB", qaLeadId, "qa_lead", {
      match_id: matchId,
      side: "own",
      period: 1,
      term_code: "pass",
      pass_id: passId,
    });
    expect(assignRes.status).toBe(409);
    expect(assignRes.error).toBe("match_signed");

    const decideRes = await postQaDecide("GCLUB", qaLeadId, "qa_lead", {
      revision_id: revId,
      decision: "accept",
    });
    expect(decideRes.status).toBe(409);
    expect(decideRes.error).toBe("match_signed");

    const correctRes = await postQaCorrect("GCLUB", qaLeadId, "qa_lead", {
      revision_id: revId,
      reason: "late edit",
      video_ms: 5100,
    });
    expect(correctRes.status).toBe(409);
    expect(correctRes.error).toBe("match_signed");
  });

  it("C4: getMatchDetail hides other users passes from a blind holder", async () => {
    const { matchId } = await setupMatch("R1B_C4_BLIND");
    const pBlind = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open') RETURNING id`,
      [matchId, annotatorId]
    );
    await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted')`,
      [matchId, analystId]
    );

    const res = await TAGGING_GET(
      new Request(`http://localhost:3600/api/tagging?op=match&id=${matchId}`, {
        headers: { Cookie: `mz_session=${annotatorToken}` },
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.passes).toHaveLength(1);
    expect(body.passes[0].id).toBe(pBlind.rows[0].id);
  });

  it("C5: client_op_id collision with another pass returns 409 client_op_id_conflict", async () => {
    const { matchId, assetId } = await setupMatch("R1B_C5_COLLISION");
    const p1 = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status, media_asset_id) VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted', $3) RETURNING id`,
      [matchId, analystId, assetId]
    );
    const p2 = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status, media_asset_id) VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open', $3) RETURNING id`,
      [matchId, annotatorId, assetId]
    );
    await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by) VALUES ('GCLUB', $1, $2, 'event', 'human', 'R1B_SHARED_OP_ID', $3)`,
      [matchId, p1.rows[0].id, analystId]
    );

    const res = await annotate("GCLUB", annotatorId, "annotator", {
      pass_id: p2.rows[0].id,
      term_code: "pass",
      side: "own",
      video_ms: 5000,
      qualifiers: { outcome: "completed" },
      participants: { actor: "OWN_10", intended_recipient: "OWN_10" },
      client_op_id: "R1B_SHARED_OP_ID",
    });
    expect(res.status).toBe(409);
    expect(res.error).toBe("client_op_id_conflict");
  });

  it("C6: postQaCorrect refuses cross-period correction (moving period 1 event to period 2)", async () => {
    const { matchId } = await setupMatch("R1B_C6_PERIOD");
    const p = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted') RETURNING id`,
      [matchId, annotatorId]
    );
    const a = await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by) VALUES ('GCLUB', $1, $2, 'event', 'human', 'R1B_C6_A1', $3) RETURNING id`,
      [matchId, p.rows[0].id, annotatorId]
    );
    const r = await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, created_by)
       VALUES ('GCLUB', $1, 1, 'active', 'pass', 'own', 5000, 1, 4000, '{"outcome":"completed"}', '{"actor":"OWN_10","intended_recipient":"OWN_10"}', $2) RETURNING id`,
      [a.rows[0].id, annotatorId]
    );

    const res = await postQaCorrect("GCLUB", qaLeadId, "qa_lead", {
      revision_id: r.rows[0].id,
      reason: "move to second half",
      video_ms: 65000, // period 2!
    });
    expect(res.status).toBe(400);
    expect(res.error).toBe("cross_period_correction");
  });

  it("C7: annotate checks pass.media_asset_id duration_ms, not another match asset", async () => {
    const { matchId, rightsId } = await setupMatch("R1B_C7_ASSET");
    // Second asset on same match is shorter (30s) while first is 120s
    const shortAsset = await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'short.mp4', $2, 100, 'def', 30000, 'completed', $3) RETURNING id`,
      [matchId, `GCLUB/${matchId}/short.mp4`, rightsId]
    );
    const pShort = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status, media_asset_id) VALUES ('GCLUB', $1, $2, 'primary', false, 'open', $3) RETURNING id`,
      [matchId, annotatorId, shortAsset.rows[0].id]
    );

    const res = await annotate("GCLUB", annotatorId, "annotator", {
      pass_id: pShort.rows[0].id,
      term_code: "pass",
      side: "own",
      video_ms: 45000, // > 30000ms shortAsset, < 120000ms first asset
      qualifiers: { outcome: "completed" },
      participants: { actor: "OWN_10", intended_recipient: "OWN_10" },
      client_op_id: "R1B_C7_OP",
    });
    expect(res.status).toBe(400);
    expect(res.error).toBe("capture_after_video_end");
  });
});
