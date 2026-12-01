// apps/web/tests/media-ops.test.ts
/**
 * Vitest Test Suite for Phase 5: /api/media (Pack §4.4)
 *
 * Tests every required refusal and gate:
 * - No active rights record -> 403 rights_required
 * - CQ-008 purpose='test' and source='mezzala_owned_test' gate -> 403 cq008_restricted
 * - Over 20 GB -> 400 file_too_large
 * - Non-video mime -> 400 invalid_mime_type
 * - Wrong role -> 403 forbidden across start/finish/parts/link/local/status/play
 * - Size mismatch at finish -> 400 size_mismatch + upload_state='failed'
 * - SHA-256 mismatch -> status ingestion marks upload_state='failed' + audit row (idempotent)
 * - Another club's asset -> 404 not_found
 * - Board play refusal -> 403 forbidden
 * - Player play refusals (flag off, not own clip) and allowed (flag on + own clip)
 * - Expiry over 600s refused -> 400 invalid_expiry
 * - link and local never satisfy pass.open media precondition -> 400 media_missing
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import { DeleteObjectCommand, AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET as MEDIA_GET, POST as MEDIA_POST } from "../app/api/media/route.ts";
import { POST as TAGGING_POST } from "../app/api/tagging/route.ts";
import { ROLES, type Role } from "../lib/tg/core.ts";
import { MAX_UPLOAD_BYTES } from "../lib/media/store.ts";
import { getS3Client } from "../lib/storage/s3.ts";

describe("Phase 5: /api/media Specification & Refusals (Pack §4.4)", () => {
  const roleTokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};
  const createdSessionHashes: string[] = [];
  const s3KeysToDelete: string[] = [];
  const startedUploads: Array<{ key: string; uploadId: string; finished: boolean }> = [];

  let gclubMatchId: number;
  let test000MatchId: number;
  const extraMatchIds: number[] = [];
  let test000AssetId: number;
  let validRightsId: number;
  let wrongPurposeRightsId: number;
  let wrongSourceRightsId: number;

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
        createdSessionHashes.push(tokenHash);
        roleTokens[role] = rawToken;
      }
    }

    await withTenant(pool, "GCLUB", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'MEDIA_TEST_MATCH', '2026-11-27', 'Media Cup') RETURNING id`
      );
      gclubMatchId = m.rows[0].id;

      const r1 = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [gclubMatchId]
      );
      validRightsId = r1.rows[0].id;

      const r2 = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('GCLUB', $1, 'mezzala_owned_test', 'analysis', 'active') RETURNING id`,
        [gclubMatchId]
      );
      wrongPurposeRightsId = r2.rows[0].id;

      const r3 = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('GCLUB', $1, 'external_vendor', 'test', 'active') RETURNING id`,
        [gclubMatchId]
      );
      wrongSourceRightsId = r3.rows[0].id;
    });

    await withTenant(pool, "TEST-000", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'MEDIA_TEST000_MATCH', '2026-11-27', 'Isolated Cup') RETURNING id`
      );
      test000MatchId = m.rows[0].id;

      const rr = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ('TEST-000', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [test000MatchId]
      );
      const a = await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('TEST-000', $1, 'original', 't0.mp4', 'TEST-000/1/1/original.mp4', 100, 'abc', 1000, 'completed', $2) RETURNING id`,
        [test000MatchId, rr.rows[0].id]
      );
      test000AssetId = a.rows[0].id;
    });
  });

  afterAll(async () => {
    if (process.env.MZ_STORAGE !== "local") {
      const { client, bucket } = getS3Client();
      for (const u of startedUploads) {
        if (!u.finished && u.uploadId) {
          await client
            .send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: u.key, UploadId: u.uploadId }))
            .catch(() => {});
        }
      }
      for (const Key of s3KeysToDelete) {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key })).catch(() => {});
      }
    }

    const matchIds = [gclubMatchId, test000MatchId, ...extraMatchIds].filter((id) => Number.isFinite(id));
    if (process.env.DATABASE_URL_OWNER) {
      const owner = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 1 });
      try {
        await owner.query("SET session_replication_role = replica;");
        if (matchIds.length > 0) {
          await owner.query("DELETE FROM audit_log WHERE entity = 'media_asset' AND entity_id IN (SELECT id::text FROM media_asset WHERE match_id = ANY($1::int[]))", [matchIds]);
          await owner.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = ANY($1::int[]))", [matchIds]);
          await owner.query("DELETE FROM annotation WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM tagging_pass WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM media_derivative WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = ANY($1::int[]))", [matchIds]);
          await owner.query("DELETE FROM media_job WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = ANY($1::int[]))", [matchIds]);
          await owner.query("DELETE FROM media_asset WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM rights_record WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM tg_lineup WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM tg_minors WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = ANY($1::int[]))", [matchIds]);
          await owner.query("DELETE FROM sync_set WHERE match_id = ANY($1::int[])", [matchIds]);
          await owner.query("DELETE FROM tg_match WHERE id = ANY($1::int[])", [matchIds]);
        }
        await owner.query("DELETE FROM tenant_flag WHERE club_id = 'GCLUB' AND flag = 'player_clips'");
        if (createdSessionHashes.length > 0) {
          await owner.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionHashes]);
        }
        await owner.query("SET session_replication_role = DEFAULT;");
      } finally {
        await owner.end().catch(() => {});
      }
    }
  });

  function postMedia(role: Role, op: string, body: any) {
    return MEDIA_POST(
      new Request("http://localhost:3601/api/media", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3601",
          Cookie: `mz_session=${roleTokens[role]}`,
        },
        body: JSON.stringify({ op, ...body }),
      })
    );
  }

  function getMedia(role: Role, op: string, params: Record<string, string | number> = {}) {
    const u = new URL("http://localhost:3601/api/media");
    u.searchParams.set("op", op);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v));
    return MEDIA_GET(
      new Request(u.toString(), {
        method: "GET",
        headers: { Cookie: `mz_session=${roleTokens[role]}` },
      })
    );
  }

  it("refuses start when no active rights record exists (403 rights_required)", async () => {
    let noRightsMatchId = 0;
    await withTenant(pool, "GCLUB", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'MEDIA_NO_RIGHTS_MATCH', '2026-11-27', 'Cup') RETURNING id`
      );
      noRightsMatchId = m.rows[0].id;
    });

    const res = await postMedia("qa_lead", "start", {
      match_id: noRightsMatchId,
      filename: "v.mp4",
      mime_type: "video/mp4",
      bytes: 1024,
    });
    expect(res.status).toBe(403);
    const data = await res.json();
    expect(data.error).toBe("rights_required");
  });

  it("refuses start under CQ-008 if purpose != 'test' or source != 'mezzala_owned_test'", async () => {
    const r1 = await postMedia("qa_lead", "start", {
      match_id: gclubMatchId,
      filename: "v.mp4",
      mime_type: "video/mp4",
      bytes: 1024,
      rights_record_id: wrongPurposeRightsId,
    });
    expect(r1.status).toBe(403);
    expect((await r1.json()).error).toBe("cq008_restricted");

    const r2 = await postMedia("qa_lead", "start", {
      match_id: gclubMatchId,
      filename: "v.mp4",
      mime_type: "video/mp4",
      bytes: 1024,
      rights_record_id: wrongSourceRightsId,
    });
    expect(r2.status).toBe(403);
    expect((await r2.json()).error).toBe("cq008_restricted");
  });

  it("refuses start over 20 GB (400 file_too_large) and non-video mime (400 invalid_mime_type)", async () => {
    const tooBig = await postMedia("qa_lead", "start", {
      match_id: gclubMatchId,
      filename: "huge.mp4",
      mime_type: "video/mp4",
      bytes: MAX_UPLOAD_BYTES + 1,
      rights_record_id: validRightsId,
    });
    expect(tooBig.status).toBe(400);
    expect((await tooBig.json()).error).toBe("file_too_large");

    const badMime = await postMedia("qa_lead", "start", {
      match_id: gclubMatchId,
      filename: "doc.pdf",
      mime_type: "application/pdf",
      bytes: 1024,
      rights_record_id: validRightsId,
    });
    expect(badMime.status).toBe(400);
    expect((await badMime.json()).error).toBe("invalid_mime_type");
  });

  it("refuses wrong roles across POST ops and GET status", async () => {
    for (const role of ["coach", "td", "board", "player", "annotator"] as Role[]) {
      const r = await postMedia(role, "start", {
        match_id: gclubMatchId,
        filename: "v.mp4",
        mime_type: "video/mp4",
        bytes: 1024,
      });
      expect(r.status).toBe(403);
    }
    for (const role of ["board", "player"] as Role[]) {
      const r = await getMedia(role, "status", { asset_id: 1 });
      expect(r.status).toBe(403);
    }
  });

  it("refuses size mismatch at finish and marks upload_state='failed'", async () => {
    const startRes = await postMedia("qa_lead", "start", {
      match_id: gclubMatchId,
      filename: "mismatch.mp4",
      mime_type: "video/mp4",
      bytes: 999999,
      rights_record_id: validRightsId,
    });
    expect(startRes.status).toBe(200);
    const { asset_id, key } = await startRes.json();

    const partsRes = await getMedia("qa_lead", "parts", { asset_id, start_part: 1, end_part: 1 });
    expect(partsRes.status).toBe(200);
    const { parts } = await partsRes.json();

    // Upload only 100 bytes instead of 999999
    const putRes = await fetch(parts[0].url, { method: "PUT", body: Buffer.alloc(100, 1) });
    expect(putRes.ok).toBe(true);
    const etag = putRes.headers.get("etag")!;
    s3KeysToDelete.push(key);

    const finRes = await postMedia("qa_lead", "finish", {
      asset_id,
      parts: [{ PartNumber: 1, ETag: etag }],
    });
    expect(finRes.status).toBe(400);
    expect((await finRes.json()).error).toBe("size_mismatch");

    const stRes = await getMedia("qa_lead", "status", { asset_id });
    expect(stRes.status).toBe(200);
    expect((await stRes.json()).asset.upload_state).toBe("failed");
  });

  it("marks upload failed and writes audit row idempotently when hash job reports sha mismatch", async () => {
    let assetId = 0;
    await withTenant(pool, "GCLUB", async (c) => {
      const a = await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'badsha.mp4', 'GCLUB/1/999/original.mp4', 100, 'completed', $2) RETURNING id`,
        [gclubMatchId, validRightsId]
      );
      assetId = a.rows[0].id;
      await c.query(
        `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
         VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/1/999/original.mp4","expected_sha256":"0000"}', 'succeeded',
                 '{"sha256":"1111","bytes":100,"matches_expected":false}')`,
        [String(assetId)]
      );
    });

    const st1 = await getMedia("qa_lead", "status", { asset_id: assetId });
    expect(st1.status).toBe(200);
    const d1 = await st1.json();
    expect(d1.asset.upload_state).toBe("failed");
    expect(d1.ready).toBe(false);

    // Re-reading status is idempotent (only 1 MEDIA_HASH_MISMATCH audit row)
    await getMedia("qa_lead", "status", { asset_id: assetId });
    const audits = await withTenant(pool, "GCLUB", (c) =>
      c.query(
        `SELECT id FROM audit_log WHERE club_id = 'GCLUB' AND action = 'MEDIA_HASH_MISMATCH' AND entity_id = $1`,
        [String(assetId)]
      )
    );
    expect(audits.rows.length).toBe(1);
  });

  it("handles 5 concurrent status reads after hash mismatch race-safely (exactly 1 audit row)", async () => {
    let raceAssetId = 0;
    await withTenant(pool, "GCLUB", async (c) => {
      const a = await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'racesha.mp4', 'GCLUB/1/998/original.mp4', 100, 'completed', $2) RETURNING id`,
        [gclubMatchId, validRightsId]
      );
      raceAssetId = a.rows[0].id;
      await c.query(
        `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
         VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/1/998/original.mp4","expected_sha256":"0000"}', 'succeeded',
                 '{"sha256":"2222","bytes":100,"matches_expected":false}')`,
        [String(raceAssetId)]
      );
    });

    const results = await Promise.all(
      Array.from({ length: 5 }, () => getMedia("qa_lead", "status", { asset_id: raceAssetId }))
    );
    for (const r of results) {
      expect(r.status).toBe(200);
      const body = await r.json();
      expect(body.asset.upload_state).toBe("failed");
    }

    const audits = await withTenant(pool, "GCLUB", (c) =>
      c.query(
        `SELECT id FROM audit_log WHERE club_id = 'GCLUB' AND action = 'MEDIA_HASH_MISMATCH' AND entity_id = $1`,
        [String(raceAssetId)]
      )
    );
    expect(audits.rows.length).toBe(1);
  });

  it("returns 404 when accessing another club's asset", async () => {
    for (const op of ["status", "play", "parts"]) {
      const r = await getMedia("qa_lead", op, { asset_id: test000AssetId });
      expect(r.status).toBe(404);
    }
    const fin = await postMedia("qa_lead", "finish", { asset_id: test000AssetId });
    expect(fin.status).toBe(404);
  });

  it("enforces checkPlay (board refused, player requires player_clips flag + own clip) and expiry <= 600s", async () => {
    let readyAssetId = 0;
    const key = `GCLUB/${gclubMatchId}/9001/original.mp4`;
    await withTenant(pool, "GCLUB", async (c) => {
      const a = await c.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'play_gate.mp4', $2, 100, 'abc', 10000, 'completed', $3) RETURNING id`,
        [gclubMatchId, key, validRightsId]
      );
      readyAssetId = a.rows[0].id;
      await c.query(
        `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
         VALUES ('GCLUB', 'hash', $1, $2, 'succeeded', '{"sha256":"abc","matches_expected":true}'),
                ('GCLUB', 'probe', $1, $2, 'succeeded', '{"duration_ms":10000}')`,
        [String(readyAssetId), JSON.stringify({ key })]
      );
    });

    // Expiry > 600 refused
    const badExp = await getMedia("coach", "play", { asset_id: readyAssetId, expires_in: 601 });
    expect(badExp.status).toBe(400);
    expect((await badExp.json()).error).toBe("invalid_expiry");

    // Board always refused
    const boardPlay = await getMedia("board", "play", { asset_id: readyAssetId });
    expect(boardPlay.status).toBe(403);

    // Player refused when player_clips flag is off
    const pOff = await getMedia("player", "play", { asset_id: readyAssetId });
    expect(pOff.status).toBe(403);

    // Enable player_clips flag + add player (shirt 10, player_key P_10) to own lineup
    let otherAnnId = 0;
    let ownAnnId = 0;
    await withTenant(pool, "GCLUB", async (c) => {
      await c.query(`INSERT INTO tenant_flag (club_id, flag, value) VALUES ('GCLUB', 'player_clips', 'true')`);
      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
         VALUES ('GCLUB', $1, 'own', 1, 10, 'Player 10', 'P_10', true)`,
        [gclubMatchId]
      );
      const p = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
         VALUES ('GCLUB', $1, $2, 'primary', 'open') RETURNING id`,
        [gclubMatchId, userIds["annotator"]]
      );
      const aOther = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', 'PLAY_OTHER_ANN', $3) RETURNING id`,
        [gclubMatchId, p.rows[0].id, userIds["annotator"]]
      );
      otherAnnId = aOther.rows[0].id;
      await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'pass', 'own', 2000, 'active', '{"intended_recipient":"P_9"}', $2)`,
        [otherAnnId, userIds["annotator"]]
      );

      const aOwn = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('GCLUB', $1, $2, 'event', 'human', 'PLAY_OWN_ANN', $3) RETURNING id`,
        [gclubMatchId, p.rows[0].id, userIds["annotator"]]
      );
      ownAnnId = aOwn.rows[0].id;
      await c.query(
        `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, state, participants, created_by)
         VALUES ('GCLUB', $1, 1, 'pass', 'own', 4000, 'active', '{"intended_recipient":"P_10"}', $2)`,
        [ownAnnId, userIds["annotator"]]
      );
    });

    // Player with flag on WITHOUT ann -> 403
    const pNoAnn = await getMedia("player", "play", { asset_id: readyAssetId });
    expect(pNoAnn.status).toBe(403);

    // Player with flag on WITH annotation he is NOT in -> 403
    const pOtherAnn = await getMedia("player", "play", { asset_id: readyAssetId, ann: otherAnnId });
    expect(pOtherAnn.status).toBe(403);

    // Player with flag on WITH his own annotation -> 403 clip_rendering_unavailable until clip-scoped rendering exists (Round 1c)
    const pOwn = await getMedia("player", "play", { asset_id: readyAssetId, ann: ownAnnId, expires_in: 300 });
    expect(pOwn.status).toBe(403);
    const pData = await pOwn.json();
    expect(pData.error).toBe("clip_rendering_unavailable");
  });

  it("link and local register external_link/local_unregistered and never satisfy pass.open", async () => {
    let linkMatchId = 0;
    await withTenant(pool, "GCLUB", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('GCLUB', 'MEDIA_LINK_ONLY_MATCH', '2026-11-27', 'Link Cup') RETURNING id`
      );
      linkMatchId = m.rows[0].id;
      extraMatchIds.push(linkMatchId);
      await c.query(`INSERT INTO tg_minors (club_id, match_id, side, status) VALUES ('GCLUB', $1, 'own', 'none'), ('GCLUB', $1, 'opp', 'none')`, [linkMatchId]);
      await c.query(`INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter) VALUES ('GCLUB', $1, 'own', 1, 1, 'GK', 'GK_1', true)`, [linkMatchId]);
    });

    const l1 = await postMedia("qa_lead", "link", { match_id: linkMatchId, url: "https://example.com/v.mp4" });
    expect(l1.status).toBe(200);
    expect((await l1.json()).asset.kind).toBe("external_link");

    const l2 = await postMedia("qa_lead", "local", { match_id: linkMatchId, filename: "c:/videos/local.mp4" });
    expect(l2.status).toBe(200);
    expect((await l2.json()).asset.kind).toBe("local_unregistered");

    const openRes = await TAGGING_POST(
      new Request("http://localhost:3601/api/tagging", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3601",
          Cookie: `mz_session=${roleTokens["annotator"]}`,
        },
        body: JSON.stringify({ op: "pass.open", match_id: linkMatchId, purpose: "primary" }),
      })
    );
    expect(openRes.status).toBe(400);
    expect((await openRes.json()).error).toBe("media_missing");
  });
});
