// apps/web/tests/round2-validation.test.ts
/**
 * Round 2: Validation hardening — failing tests first, then fixes.
 *
 * Findings:
 * V1 – NaN/0 IDs from searchParams: Number("") = 0, Number("abc") = NaN passed silently to store
 * V2 – body.op injection: body.op as array/object is cast to "[object Object]" by String()
 * V3 – expiresIn empty-string: expParam !== null but == "" means Number("") = 0 passes the null check
 * V4 – POST parts coercion: Number(undefined) = NaN, Number(null) = 0 for start/end part
 * V5 – mime_type uncapped: arbitrarily long mime_type accepted without truncation
 * V6 – linkMedia url length: arbitrarily long url string accepted
 * V7 – qa GET NaN match_id: Number("abc") = NaN passed to getQaQueue / getQaItem
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { GET as MEDIA_GET, POST as MEDIA_POST } from "../app/api/media/route.ts";
import { GET as TAGGING_GET, POST as TAGGING_POST } from "../app/api/tagging/route.ts";
import { GET as QA_GET, POST as QA_POST } from "../app/api/qa/route.ts";

function makeReq(
  url: string,
  method: "GET" | "POST",
  token: string,
  body?: object
): Request {
  const headers: Record<string, string> = { Cookie: `mz_session=${token}` };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
  }
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Round 2: Validation Hardening", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const hashes: string[] = [];
  let matchId = 0;
  let rightsId = 0;
  let assetId = 0;

  beforeAll(async () => {
    // Create sessions for qa_lead and annotator
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["annotator", "annotator1@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      hashes.push(hash);
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
        [hash, u.id]
      );
      tokens[role] = raw;
    }

    // Create minimal match + rights + asset for media tests
    await ownerPool.query("SET session_replication_role = replica;");
    const t1 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'RV2A', 'RV2 Home', 'ف1') RETURNING id"
    )).rows[0].id;
    const t2 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'RV2B', 'RV2 Away', 'ف2') RETURNING id"
    )).rows[0].id;
    matchId = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'RV2-M1', $1, $2, '2026-11-01') RETURNING id",
      [t1, t2]
    )).rows[0].id;
    rightsId = (await ownerPool.query(
      "INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id",
      [matchId]
    )).rows[0].id;
    assetId = (await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'rv2.mp4', 'GCLUB/rv2/rv2.mp4', 1024, 'uploading', $2) RETURNING id`,
      [matchId, rightsId]
    )).rows[0].id;
    await ownerPool.query(
      `UPDATE media_asset SET upload_part_data = '{"uploadId":"local-rv2"}' WHERE id = $1`,
      [assetId]
    );
    await ownerPool.query("SET session_replication_role = DEFAULT;");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM sessions WHERE token_hash = ANY($1)", [hashes]);
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query(`DELETE FROM media_asset WHERE match_id = $1`, [matchId]);
      await ownerPool.query(`DELETE FROM rights_record WHERE id = $1`, [rightsId]);
      await ownerPool.query(`DELETE FROM tg_match WHERE id = $1`, [matchId]);
      await ownerPool.query("DELETE FROM tg_team WHERE code IN ('RV2A', 'RV2B')");
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  // ─── V1: NaN/zero IDs in GET /api/media?op=status ──────────────────────────
  it("V1a: media GET status with asset_id=abc returns 400 (NaN id rejected)", async () => {
    const res = await MEDIA_GET(
      makeReq("http://localhost:3600/api/media?op=status&asset_id=abc", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  it("V1b: media GET status with asset_id= (empty) returns 400 (zero id rejected)", async () => {
    const res = await MEDIA_GET(
      makeReq("http://localhost:3600/api/media?op=status&asset_id=", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  it("V1c: media GET play with asset_id=0 returns 400 (zero id rejected)", async () => {
    const res = await MEDIA_GET(
      makeReq("http://localhost:3600/api/media?op=play&asset_id=0", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  // ─── V2: body.op injection ──────────────────────────────────────────────────
  it("V2: body.op as array is rejected with 400 unknown_op", async () => {
    const res = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${tokens.qa_lead}`,
        },
        // body.op is an array – should NOT be cast to a valid op name
        body: JSON.stringify({ op: ["annotate", "revise"] }),
      })
    );
    // Should be 400 (unknown op / invalid op type), not a valid op execution
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe("invalid_request");

    // Singleton array ["annotate"] must also be rejected as invalid_request (not coerced to "annotate")
    const resSingle = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${tokens.qa_lead}`,
        },
        body: JSON.stringify({ op: ["annotate"], pass_id: 1, term_code: "pass", side: "own", video_ms: 1000, client_op_id: "r2-arr-op" }),
      })
    );
    expect(resSingle.status).toBe(400);
    expect((await resSingle.json()).error).toBe("invalid_request");
  });

  it("V2b: body.op as object is rejected with 400", async () => {
    const res = await QA_POST(
      new Request("http://localhost:3600/api/qa", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Cookie: `mz_session=${tokens.qa_lead}`,
        },
        body: JSON.stringify({ op: { name: "decide" } }),
      })
    );
    expect(res.status).toBe(400);
  });

  // ─── V3: expiresIn empty string ─────────────────────────────────────────────
  it("V3: media GET play with expires_in= (empty string) returns 400", async () => {
    const res = await MEDIA_GET(
      makeReq(
        `http://localhost:3600/api/media?op=play&asset_id=${assetId}&expires_in=`,
        "GET",
        tokens.qa_lead
      )
    );
    // Number("") = 0 → invalid expiry → must 400
    expect(res.status).toBe(400);
  });

  it("V3b: media GET parts with expires_in= (empty string) returns 400", async () => {
    const res = await MEDIA_GET(
      makeReq(
        `http://localhost:3600/api/media?op=parts&asset_id=${assetId}&start_part=1&end_part=1&expires_in=`,
        "GET",
        tokens.qa_lead
      )
    );
    expect(res.status).toBe(400);
  });

  // ─── V4: POST parts body coercion ───────────────────────────────────────────
  it("V4a: POST parts with start_part=null returns 400 (NaN coercion rejected)", async () => {
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=parts", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ asset_id: assetId, start_part: null, end_part: null }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("V4b: POST parts with start_part=abc string returns 400", async () => {
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=parts", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ asset_id: assetId, start_part: "abc", end_part: "xyz" }),
      })
    );
    expect(res.status).toBe(400);
  });

  // ─── V5: mime_type length cap ────────────────────────────────────────────────
  it("V5: startMediaUpload with mime_type > 128 chars returns 400", async () => {
    const longMime = "video/" + "x".repeat(200);
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          match_id: matchId,
          rights_record_id: rightsId,
          filename: "test.mp4",
          mime_type: longMime,
          bytes: 1024,
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  // ─── V6: linkMedia url length ────────────────────────────────────────────────
  it("V6: linkMedia with url longer than 2048 chars returns 400", async () => {
    const longUrl = "https://example.com/" + "a".repeat(3000);
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ match_id: matchId, url: longUrl }),
      })
    );
    expect(res.status).toBe(400);
  });

  // ─── V7: QA GET NaN match_id ─────────────────────────────────────────────────
  it("V7a: GET /api/qa?op=queue&match_id=abc returns 400 (NaN id)", async () => {
    const res = await QA_GET(
      makeReq("http://localhost:3600/api/qa?op=queue&match_id=abc", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  it("V7b: GET /api/qa?op=item&item_id=xyz returns 400 (NaN id)", async () => {
    const res = await QA_GET(
      makeReq("http://localhost:3600/api/qa?op=item&item_id=xyz", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  it("V7c: GET /api/tagging?op=match&id=abc returns 400 (NaN id)", async () => {
    const res = await TAGGING_GET(
      makeReq("http://localhost:3600/api/tagging?op=match&id=abc", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });

  it("V7d: GET /api/tagging?op=annotations&match=0 returns 400 (zero id)", async () => {
    const res = await TAGGING_GET(
      makeReq("http://localhost:3600/api/tagging?op=annotations&match=0", "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(400);
  });
});
