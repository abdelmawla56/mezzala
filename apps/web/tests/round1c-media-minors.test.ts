// apps/web/tests/round1c-media-minors.test.ts
/**
 * Round 1c: Failing-first tests for Media & Minors findings.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET as MEDIA_GET, POST as MEDIA_POST } from "../app/api/media/route.ts";
import { POST as TAGGING_POST } from "../app/api/tagging/route.ts";
import { completeMultipart } from "../lib/storage/s3.ts";

describe("Round 1c: Media & Minors Security Findings", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const createdSessionHashes: string[] = [];
  let matchId = 0;
  let rightsId = 0;
  let failedAssetId = 0;
  let readyAssetId = 0;
  let ownAnnId = 0;

  beforeAll(async () => {
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["player", "player@mezzala.test"],
      ["annotator", "annotator1@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      createdSessionHashes.push(hash);
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
        [hash, u.id]
      );
      tokens[role] = raw;
    }

    const t1 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1CH', 'R1c Home', 'فريق 1') RETURNING id"
    )).rows[0].id;
    const t2 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1CA', 'R1c Away', 'فريق 2') RETURNING id"
    )).rows[0].id;
    matchId = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'R1C-M1', $1, $2, '2026-10-10') RETURNING id",
      [t1, t2]
    )).rows[0].id;

    rightsId = (await ownerPool.query(
      "INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id",
      [matchId]
    )).rows[0].id;

    // Hash-failed asset
    failedAssetId = (await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'failed.mp4', 'GCLUB/r1c/failed.mp4', 100, 'failed', $2) RETURNING id`,
      [matchId, rightsId]
    )).rows[0].id;

    // Ready asset for player playback check
    const key = `GCLUB/${matchId}/9100/original.mp4`;
    readyAssetId = (await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'ready.mp4', $2, 100, 'abc', 10000, 'completed', $3) RETURNING id`,
      [matchId, key, rightsId]
    )).rows[0].id;

    await ownerPool.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
       VALUES ('GCLUB', 'hash', $1, $2, 'succeeded', '{"sha256":"abc","matches_expected":true}'),
              ('GCLUB', 'probe', $1, $2, 'succeeded', '{"duration_ms":10000}')`,
      [String(readyAssetId), JSON.stringify({ key })]
    );

    const annUser = (await pool.query("SELECT id FROM users WHERE email = 'annotator1@mezzala.test'")).rows[0].id;
    await ownerPool.query(`INSERT INTO tenant_flag (club_id, flag, value) VALUES ('GCLUB', 'player_clips', 'true')`);
    await ownerPool.query(
      `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
       VALUES ('GCLUB', $1, 'own', 1, 10, 'Player 10', 'P_10', true)`,
      [matchId]
    );
    const passId = (await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status) VALUES ('GCLUB', $1, $2, 'primary', 'open') RETURNING id`,
      [matchId, annUser]
    )).rows[0].id;
    ownAnnId = (await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
       VALUES ('GCLUB', $1, $2, 'event', 'human', 'r1c-own-ann', $3) RETURNING id`,
      [matchId, passId, annUser]
    )).rows[0].id;
    await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, participants, created_by)
       VALUES ('GCLUB', $1, 1, 'pass', 'own', 4000, 'active', '{"intended_recipient":"P_10"}', $2)`,
      [ownAnnId, annUser]
    );
  });

  afterAll(async () => {
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionHashes]);
      await ownerPool.query("DELETE FROM annotation_revision WHERE annotation_id = $1", [ownAnnId]);
      await ownerPool.query("DELETE FROM annotation WHERE id = $1", [ownAnnId]);
      await ownerPool.query("DELETE FROM tagging_pass WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_lineup WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM media_job WHERE asset_ref IN ($1, $2)", [String(failedAssetId), String(readyAssetId)]);
      await ownerPool.query("DELETE FROM media_asset WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM rights_record WHERE id = $1", [rightsId]);
      await ownerPool.query("DELETE FROM tg_match WHERE id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tenant_flag WHERE club_id = 'GCLUB' AND flag = 'player_clips'");
      await ownerPool.query("DELETE FROM audit_log WHERE (entity = 'media_asset' AND entity_id IN ($1, $2)) OR (entity = 'tg_lineup' AND entity_id = $3)", [String(failedAssetId), String(readyAssetId), String(matchId)]);
      await ownerPool.query("DELETE FROM tg_team WHERE code IN ('R1CH', 'R1CA')");
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("1. finish must not move a failed upload back to completed (returns 409)", async () => {
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=finish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ asset_id: failedAssetId }),
      })
    );
    expect(res.status).toBe(409);
  });

  it("2. parts rejects part numbers > 10000 and expiries < 1s", async () => {
    const startRes = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          match_id: matchId,
          rights_record_id: rightsId,
          filename: "parts_test.mp4",
          mime_type: "video/mp4",
          bytes: 1024,
        }),
      })
    );
    const { asset_id } = await startRes.json();

    const badPartRes = await MEDIA_GET(
      new Request(`http://localhost:3600/api/media?op=parts&asset_id=${asset_id}&start_part=10001&end_part=10001`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(badPartRes.status).toBe(400);

    const badExpRes = await MEDIA_GET(
      new Request(`http://localhost:3600/api/media?op=parts&asset_id=${asset_id}&start_part=1&end_part=1&expires_in=0.5`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(badExpRes.status).toBe(400);

    const badPlayExp = await MEDIA_GET(
      new Request(`http://localhost:3600/api/media?op=play&asset_id=${readyAssetId}&expires_in=0.5`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(badPlayExp.status).toBe(400);
  });

  it("3. finish validates part numbers (1..10000, safe integer) before completing", async () => {
    const startRes = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          match_id: matchId,
          rights_record_id: rightsId,
          filename: "bad_part_num.mp4",
          mime_type: "video/mp4",
          bytes: 1024,
        }),
      })
    );
    const { asset_id } = await startRes.json();

    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=finish", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          asset_id,
          parts: [{ PartNumber: 10001, ETag: "abc" }],
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("4. player playback is refused (403) until clip-scoped rendering exists (full match video is not own clip)", async () => {
    const res = await MEDIA_GET(
      new Request(`http://localhost:3600/api/media?op=play&asset_id=${readyAssetId}&ann=${ownAnnId}&expires_in=300`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.player}` },
      })
    );
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toBe("clip_rendering_unavailable");
  });

  it("5. minors: opponent lineup drops both label AND name-like player_key when minors status is absent/unknown/present", async () => {
    const saveRes = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=lineup.save", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          match_id: matchId,
          side: "opp",
          expected_version: 0,
          players: [
            { shirt: 7, label: "John Doe", player_key: "john_doe", starter: true },
            { label: "Jane Smith", player_key: "jane_smith", starter: false },
          ],
        }),
      })
    );
    expect(saveRes.status).toBe(200);
    const saveData = await saveRes.json();
    expect(saveData.labels_dropped).toBe(true);

    const rows = (
      await ownerPool.query(
        "SELECT shirt, label, player_key FROM tg_lineup WHERE match_id = $1 AND side = 'opp' ORDER BY id",
        [matchId]
      )
    ).rows;
    expect(rows.length).toBe(2);
    for (const r of rows) {
      expect(r.label.toLowerCase()).not.toContain("john");
      expect(r.label.toLowerCase()).not.toContain("jane");
      expect(r.player_key.toLowerCase()).not.toContain("john");
      expect(r.player_key.toLowerCase()).not.toContain("jane");
    }
  });
});
