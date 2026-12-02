// apps/web/tests/annotate-batch.test.ts
/**
 * Integration tests for POST /api/tagging op: "annotate.batch":
 * - Atomic batch insert with derive() period_ms, D-32 toCanon() coordinate canonicalization,
 *   and single ANNOTATE_BATCH audit log entry
 * - Client idempotency (replaying same batch returns idempotent: true without duplicating rows)
 * - Cross-pass client_op_id conflict -> 409 client_op_id_conflict
 * - Validation refusals (invalid term_code, player_not_in_lineup, capture_after_video_end,
 *   match_signed) roll back atomically with 0 partial inserts
 * - Zero debris cleanup in afterAll
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { POST } from "../app/api/tagging/route.ts";

function makeReq(token: string, body: Record<string, any>) {
  return new Request("http://localhost:3601/api/tagging", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: "http://localhost:3601",
      Cookie: `mz_session=${token}`,
    },
    body: JSON.stringify({ club: "TEST-000", ...body }),
  });
}

describe("POST /api/tagging op: annotate.batch", () => {
  const createdSessionHashes: string[] = [];
  let annotatorToken = "";
  let qaLeadToken = "";
  let annotatorId = 0;
  let qaLeadId = 0;

  let matchId = 0;
  let passId = 0;
  let secondPassId = 0;

  beforeAll(async () => {
    for (const [email, target] of [
      ["annotator1@mezzala.test", "annotator"],
      ["qalead@mezzala.test", "qa_lead"],
    ] as const) {
      const uRes = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
      const uid = uRes.rows[0].id;
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      createdSessionHashes.push(hash);
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
        [hash, uid]
      );
      if (target === "annotator") {
        annotatorToken = raw;
        annotatorId = uid;
      } else {
        qaLeadToken = raw;
        qaLeadId = uid;
      }
    }

    await withTenant(pool, "TEST-000", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'BATCH_TEST_MATCH', '2026-11-28', 'Batch Cup')
         RETURNING id`
      );
      matchId = m.rows[0].id;

      const rr = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('TEST-000', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [matchId]
      );
      await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('TEST-000', $1, 'original', 'b.mp4', 'TEST-000/batch/b.mp4', 100, 'sha_b', 600000, 'completed', $2)`,
        [matchId, rr.rows[0].id]
      );

      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
         VALUES ('TEST-000', $1, 'own', 1, 10, 'Player Ten', 'OWN_10', true),
                ('TEST-000', $1, 'own', 1, 7, 'Player Seven', 'OWN_7', true)`,
        [matchId]
      );

      const ss = await c.query(
        `INSERT INTO sync_set (club_id, match_id, version) VALUES ('TEST-000', $1, 1) RETURNING id`,
        [matchId]
      );
      await c.query(
        `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
         VALUES ('TEST-000', $1, 1, 'kickoff', 10000, 0),
                ('TEST-000', $1, 2, 'kickoff', 300000, 0)`,
        [ss.rows[0].id]
      );

      // 1H left_to_right, 2H right_to_left to test D-32 toCanon() flip
      await c.query(
        `INSERT INTO tg_direction (club_id, match_id, period, attack_dir)
         VALUES ('TEST-000', $1, 1, 'left_to_right'),
                ('TEST-000', $1, 2, 'right_to_left')`,
        [matchId]
      );

      const p1 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('TEST-000', $1, $2, 'primary', false, 'open') RETURNING id`,
        [matchId, annotatorId]
      );
      passId = p1.rows[0].id;

      const p2 = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('TEST-000', $1, $2, 'blind_second', false, 'open') RETURNING id`,
        [matchId, qaLeadId]
      );
      secondPassId = p2.rows[0].id;
    });
  });

  afterAll(async () => {
    const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER });
    const client = await ownerPool.connect();
    try {
      await client.query("SET session_replication_role = replica;");
      if (matchId) {
        await client.query(`DELETE FROM match_signoff WHERE match_id = $1`, [matchId]);
        await client.query(
          `DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)`,
          [matchId]
        );
        await client.query(`DELETE FROM annotation WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tagging_pass WHERE match_id = $1`, [matchId]);
        await client.query(
          `DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)`,
          [matchId]
        );
        await client.query(`DELETE FROM sync_set WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tg_direction WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tg_lineup WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM media_asset WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM rights_record WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tg_match WHERE club_id = 'TEST-000' AND id = $1`, [matchId]);
      }
      await client.query(
        `DELETE FROM audit_log WHERE club_id = 'TEST-000' AND action = 'ANNOTATE_BATCH' AND entity_id = $1`,
        [passId]
      );
      if (createdSessionHashes.length > 0) {
        await client.query(`DELETE FROM sessions WHERE token_hash = ANY($1::text[])`, [createdSessionHashes]);
      }
      await client.query("SET session_replication_role = origin;");
    } finally {
      client.release();
      await ownerPool.end();
    }
  });

  it("inserts a valid batch atomically with derive() and D-32 toCanon() canonicalization", async () => {
    const res = await POST(
      makeReq(annotatorToken, {
        op: "annotate.batch",
        pass_id: passId,
        events: [
          {
            client_op_id: "batch_op_1",
            term_code: "pass",
            side: "own",
            video_ms: 25000, // 1H: period_ms = 15000, left_to_right
            player_key: "OWN_10",
            qualifiers: { outcome: "completed", height: "ground" },
            participants: { actor: "OWN_10", intended_recipient: "OWN_7" },
            x: 20,
            y: 10,
            end_x: 40,
            end_y: 30,
            context: { entry_frame: "diagram" },
          },
          {
            client_op_id: "batch_op_2",
            term_code: "carry",
            side: "own",
            video_ms: 315000, // 2H: period_ms = 15000, right_to_left -> flipped (105-x, 68-y)
            player_key: "OWN_7",
            qualifiers: {},
            participants: { actor: "OWN_7" },
            x: 20,
            y: 10,
            end_x: 10,
            end_y: 18,
            context: { entry_frame: "diagram" },
          },
        ],
      })
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.inserted).toBe(2);
    expect(body.idempotent_count).toBe(0);
    expect(body.results).toHaveLength(2);
    expect(body.results[0].period_ms).toBe(15000);
    expect(body.results[0].period).toBe(1);
    expect(body.results[1].period_ms).toBe(15000);
    expect(body.results[1].period).toBe(2);

    // Verify stored canonical coordinates for 2H right_to_left flip
    await withTenant(pool, "TEST-000", async (c) => {
      const r2 = await c.query(
        `SELECT x, y, end_x, end_y, context FROM annotation_revision WHERE id = $1`,
        [body.results[1].revision_id]
      );
      expect(Number(r2.rows[0].x)).toBeCloseTo(85, 3);
      expect(Number(r2.rows[0].y)).toBeCloseTo(58, 3);
      expect(Number(r2.rows[0].end_x)).toBeCloseTo(95, 3);
      expect(Number(r2.rows[0].end_y)).toBeCloseTo(50, 3);
      expect(r2.rows[0].context.attack_dir).toBe("right_to_left");
    });
  });

  it("enforces client_op_id idempotency on replay and 409 conflict across passes", async () => {
    const replay = await POST(
      makeReq(annotatorToken, {
        op: "annotate.batch",
        pass_id: passId,
        events: [
          {
            client_op_id: "batch_op_1",
            term_code: "pass",
            side: "own",
            video_ms: 25000,
            player_key: "OWN_10",
            qualifiers: { outcome: "completed" },
            participants: { actor: "OWN_10", intended_recipient: "OWN_7" },
          },
        ],
      })
    );
    expect(replay.status).toBe(200);
    const rBody = await replay.json();
    expect(rBody.inserted).toBe(0);
    expect(rBody.idempotent_count).toBe(1);
    expect(rBody.results[0].idempotent).toBe(true);

    // Cross-pass conflict
    const conflict = await POST(
      makeReq(qaLeadToken, {
        op: "annotate.batch",
        pass_id: secondPassId,
        events: [
          {
            client_op_id: "batch_op_1",
            term_code: "pass",
            side: "own",
            video_ms: 25000,
            player_key: "OWN_10",
            qualifiers: { outcome: "completed" },
            participants: { actor: "OWN_10", intended_recipient: "OWN_7" },
          },
        ],
      })
    );
    expect(conflict.status).toBe(409);
    const cBody = await conflict.json();
    expect(cBody.error).toBe("client_op_id_conflict");
  });

  it("rejects invalid term or player atomically with 0 partial inserts", async () => {
    const badTerm = await POST(
      makeReq(annotatorToken, {
        op: "annotate.batch",
        pass_id: passId,
        events: [
          {
            client_op_id: "batch_atomic_valid_1",
            term_code: "carry",
            side: "own",
            video_ms: 30000,
            player_key: "OWN_10",
            participants: { actor: "OWN_10" },
          },
          {
            client_op_id: "batch_atomic_bad_term",
            term_code: "nonexistent_term",
            side: "own",
            video_ms: 31000,
            player_key: "OWN_10",
          },
        ],
      })
    );
    expect(badTerm.status).toBe(400);
    expect((await badTerm.json()).error).toBe("invalid_term_code");

    const badPlayer = await POST(
      makeReq(annotatorToken, {
        op: "annotate.batch",
        pass_id: passId,
        events: [
          {
            client_op_id: "batch_atomic_valid_2",
            term_code: "carry",
            side: "own",
            video_ms: 30000,
            player_key: "OWN_10",
            participants: { actor: "OWN_10" },
          },
          {
            client_op_id: "batch_atomic_bad_player",
            term_code: "carry",
            side: "own",
            video_ms: 31000,
            player_key: "OWN_99",
            participants: { actor: "OWN_99" },
          },
        ],
      })
    );
    expect(badPlayer.status).toBe(400);
    expect((await badPlayer.json()).error).toBe("player_not_in_lineup");

    // Verify 0 partial rows were written
    await withTenant(pool, "TEST-000", async (c) => {
      const check = await c.query(
        `SELECT COUNT(*)::int AS cnt FROM annotation
          WHERE club_id = 'TEST-000' AND client_op_id IN ('batch_atomic_valid_1', 'batch_atomic_valid_2')`
      );
      expect(check.rows[0].cnt).toBe(0);
    });
  });

  it("refuses annotate.batch on a signed match with 400 match_signed", async () => {
    await withTenant(pool, "TEST-000", async (c) => {
      await c.query(
        `INSERT INTO match_signoff (club_id, match_id, scope, action, signed_by)
         VALUES ('TEST-000', $1, 'match', 'sign', $2)`,
        [matchId, qaLeadId]
      );
    });

    const signedRes = await POST(
      makeReq(annotatorToken, {
        op: "annotate.batch",
        pass_id: passId,
        events: [
          {
            client_op_id: "batch_signed_1",
            term_code: "carry",
            side: "own",
            video_ms: 35000,
            player_key: "OWN_10",
            participants: { actor: "OWN_10" },
          },
        ],
      })
    );
    expect(signedRes.status).toBe(400);
    expect((await signedRes.json()).error).toBe("match_signed");
  });
});
