import { describe, it, expect, vi, beforeAll, afterEach, afterAll } from "vitest";
import pg from "pg";
import { createHash, randomBytes } from "node:crypto";
import { POST as MEDIA_POST } from "../app/api/media/route";
import { finishMediaUpload, getMediaStatus } from "../lib/media/store";
import * as s3 from "../lib/storage/s3";

const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

describe("Round 1b Cluster B: Media hardening", () => {
  let userId: number;
  let sessionToken: string;
  let sessionHash: string;
  let matchId: number;
  let rightsId: number;
  const createdAssetIds: number[] = [];

  beforeAll(async () => {
    const u = await ownerPool.query(`SELECT id FROM users WHERE email = 'analyst@mezzala.test'`);
    userId = u.rows[0].id;
    sessionToken = randomBytes(32).toString("hex");
    sessionHash = createHash("sha256").update(sessionToken).digest("hex");
    await ownerPool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
      [sessionHash, userId]
    );

    const m = await ownerPool.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition) VALUES ('GCLUB', 'R1B_MEDIA_M1', '2026-12-01', 'Cup') RETURNING id`
    );
    matchId = m.rows[0].id;
    const rr = await ownerPool.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
      [matchId]
    );
    rightsId = rr.rows[0].id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    const c = await ownerPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = 'replica'");
      if (createdAssetIds.length > 0) {
        await c.query(`DELETE FROM media_job WHERE asset_ref = ANY($1::text[])`, [createdAssetIds.map(String)]);
        await c.query(`DELETE FROM media_asset WHERE id = ANY($1::int[])`, [createdAssetIds]);
      }
      await c.query(`DELETE FROM audit_log WHERE entity = 'media_asset' AND entity_id = ANY($1::text[])`, [createdAssetIds.map(String)]);
      await c.query(`DELETE FROM rights_record WHERE id = $1`, [rightsId]);
      await c.query(`DELETE FROM tg_match WHERE id = $1`, [matchId]);
      await c.query(`DELETE FROM sessions WHERE token_hash = $1`, [sessionHash]);
      await c.query("COMMIT");
    } finally {
      c.release();
      await ownerPool.end();
    }
  });

  async function insertUploadingAsset(bytes = 1000) {
    const res = await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, upload_state, rights_record_id, upload_part_data)
       VALUES ('GCLUB', $1, 'original', 'v.mp4', $2, $3, 'uploading', $4, $5) RETURNING id`,
      [matchId, `GCLUB/${matchId}/test-${Date.now()}-${Math.random()}.mp4`, bytes, rightsId, JSON.stringify({ uploadId: "u-1" })]
    );
    const id = res.rows[0].id;
    createdAssetIds.push(id);
    return id;
  }

  it("B2: finish sums only parts matching submitted manifest (PartNumber + ETag)", async () => {
    const assetId = await insertUploadingAsset(1000);
    vi.spyOn(s3, "listParts").mockResolvedValue([
      { PartNumber: 1, ETag: '"etag1"', Size: 1000 },
      // Extra unsubmitted part in S3 that pushes total over MAX_UPLOAD_BYTES if summed blindly
      { PartNumber: 2, ETag: '"extra"', Size: 25 * 1024 * 1024 * 1024 },
    ]);
    vi.spyOn(s3, "completeMultipart").mockResolvedValue(undefined as any);
    vi.spyOn(s3, "head").mockResolvedValue({ contentLength: 1000, etag: '"e"', lastModified: new Date() });

    const res = await finishMediaUpload("GCLUB", userId, {
      asset_id: assetId,
      parts: [{ PartNumber: 1, ETag: '"etag1"' }],
    });
    expect(res.status).toBe(200);
  });

  it("B3a: listParts follows NextPartNumberMarker across pages", async () => {
    const sendMock = vi
      .fn()
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 1, ETag: '"e1"', Size: 500 }],
        IsTruncated: true,
        NextPartNumberMarker: 1,
      })
      .mockResolvedValueOnce({
        Parts: [{ PartNumber: 2, ETag: '"e2"', Size: 500 }],
        IsTruncated: false,
      });
    const parts = await s3.listParts("GCLUB", "GCLUB/1/test.mp4", "upload-1", {
      client: { send: sendMock } as any,
      bucket: "mezzala-media-test",
    });
    expect(parts).toHaveLength(2);
    expect(parts[1].PartNumber).toBe(2);
    expect(sendMock).toHaveBeenCalledTimes(2);
  });

  it("B1: finish refuses failed asset (409 upload_failed) even with valid storage head", async () => {
    const assetId = await insertUploadingAsset(1000);
    await ownerPool.query(`UPDATE media_asset SET upload_state = 'failed' WHERE id = $1`, [assetId]);
    vi.spyOn(s3, "head").mockResolvedValue({ contentLength: 1000, etag: '"e"', lastModified: new Date() });

    const res = await finishMediaUpload("GCLUB", userId, { asset_id: assetId });
    expect(res.status).toBe(409);
    expect(res.error).toBe("upload_failed");
  });

  it("B3b: transient listParts error returns retryable 503 storage_unavailable", async () => {
    const assetId = await insertUploadingAsset(1000);
    const transientErr = Object.assign(new Error("S3 timeout"), { name: "TimeoutError" });
    vi.spyOn(s3, "listParts").mockRejectedValue(transientErr);

    const res = await finishMediaUpload("GCLUB", userId, {
      asset_id: assetId,
      parts: [{ PartNumber: 1, ETag: '"e1"' }],
    });
    expect(res.status).toBe(503);
    expect(res.error).toBe("storage_unavailable");
  });

  it("B4: retried finish with conflicting expected_sha256 returns 409 checksum_mismatch", async () => {
    const assetId = await insertUploadingAsset(1000);
    vi.spyOn(s3, "listParts").mockResolvedValue([{ PartNumber: 1, ETag: '"e1"', Size: 1000 }]);
    vi.spyOn(s3, "completeMultipart").mockResolvedValue(undefined as any);
    vi.spyOn(s3, "head").mockResolvedValue({ contentLength: 1000, etag: '"e"', lastModified: new Date() });

    const r1 = await finishMediaUpload("GCLUB", userId, {
      asset_id: assetId,
      parts: [{ PartNumber: 1, ETag: '"e1"' }],
      expected_sha256: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    });
    expect(r1.status).toBe(200);

    const r2 = await finishMediaUpload("GCLUB", userId, {
      asset_id: assetId,
      expected_sha256: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    });
    expect(r2.status).toBe(409);
    expect(r2.error).toBe("checksum_mismatch");
  });

  it("B5: readiness requires actual hash.sha256 and probe.duration_ms results", async () => {
    const assetId = await insertUploadingAsset(1000);
    await ownerPool.query(`UPDATE media_asset SET upload_state = 'completed' WHERE id = $1`, [assetId]);
    await ownerPool.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result, idempotency_key)
       VALUES
         ('GCLUB', 'hash', $1, '{"key":"k"}', 'succeeded', '{}'::jsonb, $2),
         ('GCLUB', 'probe', $1, '{"key":"k"}', 'succeeded', '{}'::jsonb, $3)`,
      [String(assetId), `finish:${assetId}:hash`, `finish:${assetId}:probe`]
    );

    const s1 = await getMediaStatus("GCLUB", userId, assetId);
    expect(s1.status).toBe(200);
    expect(s1.data.ready).toBe(false);

    await ownerPool.query(
      `UPDATE media_job SET result = '{"sha256":"abc","matches_expected":true}'::jsonb WHERE asset_ref = $1 AND kind = 'hash'`,
      [String(assetId)]
    );
    await ownerPool.query(
      `UPDATE media_job SET result = '{"duration_ms":20000}'::jsonb WHERE asset_ref = $1 AND kind = 'probe'`,
      [String(assetId)]
    );

    const s2 = await getMediaStatus("GCLUB", userId, assetId);
    expect(s2.status).toBe(200);
    expect(s2.data.ready).toBe(true);
  });

  it("B6: POST /api/media?op=parts rejects non-number start_part and end_part", async () => {
    const assetId = await insertUploadingAsset(1000);
    const req = new Request("http://localhost:3600/api/media?op=parts", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `mz_session=${sessionToken}`,
      },
      body: JSON.stringify({ asset_id: assetId, start_part: "1", end_part: "2" }),
    });
    const res = await MEDIA_POST(req);
    expect(res.status).toBe(400);
  });
});
