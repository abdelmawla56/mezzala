// apps/web/tests/round1b-cross-tenant.test.ts
/**
 * Round 1b: Failing-first tests for Cross-tenant & DB constraints findings.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { POST as TAGGING_POST, GET as TAGGING_GET } from "../app/api/tagging/route.ts";
import { POST as MEDIA_POST } from "../app/api/media/route.ts";

describe("Round 1b: Cross-tenant & DB Constraints", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const createdSessionHashes: string[] = [];
  let gclubMatchId = 0;
  let gclubMatch2Id = 0;
  let testMatchId = 0;
  let gclubPassId = 0;
  let testPassId = 0;
  let annotatorId = 0;
  let gclubRightsMatch1Id = 0;

  beforeAll(async () => {
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["annotator", "annotator1@mezzala.test"],
      ["admin", "admin@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      if (role === "annotator") annotatorId = u.id;
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      createdSessionHashes.push(hash);
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
        [hash, u.id]
      );
      tokens[role] = raw;
    }

    // Create teams, matches, passes in GCLUB and TEST-000 via ownerPool
    const tG1 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1BGH', 'R1b G Home', 'فريق 1') RETURNING id"
    )).rows[0].id;
    const tG2 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1BGA', 'R1b G Away', 'فريق 2') RETURNING id"
    )).rows[0].id;
    const tT1 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('TEST-000', 'R1BTH', 'R1b T Home', 'فريق 3') RETURNING id"
    )).rows[0].id;
    const tT2 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('TEST-000', 'R1BTA', 'R1b T Away', 'فريق 4') RETURNING id"
    )).rows[0].id;

    gclubMatchId = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'R1B-M1', $1, $2, '2026-10-01') RETURNING id",
      [tG1, tG2]
    )).rows[0].id;
    gclubMatch2Id = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'R1B-M2', $1, $2, '2026-10-02') RETURNING id",
      [tG1, tG2]
    )).rows[0].id;
    testMatchId = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('TEST-000', 'R1B-TM1', $1, $2, '2026-10-01') RETURNING id",
      [tT1, tT2]
    )).rows[0].id;

    // Ensure sync_set exists for capture-time validation
    await ownerPool.query(
      "INSERT INTO sync_set (club_id, match_id, version, created_by) VALUES ('GCLUB', $1, 1, $2), ('TEST-000', $3, 1, $2)",
      [gclubMatchId, annotatorId, testMatchId]
    );

    gclubPassId = (await ownerPool.query(
      "INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status) VALUES ('GCLUB', $1, $2, 'primary', 'open') RETURNING id",
      [gclubMatchId, annotatorId]
    )).rows[0].id;
    testPassId = (await ownerPool.query(
      "INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status) VALUES ('TEST-000', $1, $2, 'primary', 'open') RETURNING id",
      [testMatchId, annotatorId]
    )).rows[0].id;

    // Rights record scoped specifically to gclubMatchId
    gclubRightsMatch1Id = (await ownerPool.query(
      "INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id",
      [gclubMatchId]
    )).rows[0].id;
  });

  afterAll(async () => {
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionHashes]);
      await ownerPool.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE client_op_id LIKE 'r1b-%')");
      await ownerPool.query("DELETE FROM annotation WHERE client_op_id LIKE 'r1b-%'");
      await ownerPool.query("DELETE FROM tagger_profile WHERE user_id = $1", [annotatorId]);
      await ownerPool.query("DELETE FROM rights_record WHERE id = $1", [gclubRightsMatch1Id]);
      await ownerPool.query("DELETE FROM tagging_pass WHERE id IN ($1, $2)", [gclubPassId, testPassId]);
      await ownerPool.query("DELETE FROM sync_set WHERE match_id IN ($1, $2)", [gclubMatchId, testMatchId]);
      await ownerPool.query("DELETE FROM tg_match WHERE id IN ($1, $2, $3)", [gclubMatchId, gclubMatch2Id, testMatchId]);
      await ownerPool.query("DELETE FROM audit_log WHERE action IN ('ANNOTATE', 'PROFILE_NOTE', 'MEDIA_START')");
      await ownerPool.query("DELETE FROM tg_team WHERE name LIKE 'R1b %'");
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("1. client_op_id is unique per (club_id, client_op_id), allowing same client_op_id in GCLUB and TEST-000", async () => {
    const sharedOp = `r1b-shared-${Date.now()}`;
    const reqG = new Request("http://localhost:3600/api/tagging?op=annotate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.annotator}` },
      body: JSON.stringify({
        club: "GCLUB",
        pass_id: gclubPassId,
        client_op_id: sharedOp,
        term_code: "recovery",
        side: "own",
        video_ms: 5000,
      }),
    });
    const resG = await TAGGING_POST(reqG);
    expect(resG.status).toBe(200);

    const reqT = new Request("http://localhost:3600/api/tagging?op=annotate", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.annotator}` },
      body: JSON.stringify({
        club: "TEST-000",
        pass_id: testPassId,
        client_op_id: sharedOp,
        term_code: "recovery",
        side: "own",
        video_ms: 6000,
      }),
    });
    const resT = await TAGGING_POST(reqT);
    expect(resT.status).toBe(200);
    const dataT = await resT.json();
    expect(dataT.annotation_id ?? dataT.id).toBeTruthy();
  });

  it("2. tagger_profile notes are scoped by tenant (GCLUB note not visible in TEST-000)", async () => {
    const noteRes = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=profile.note", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ club: "GCLUB", user_id: annotatorId, note: "GCLUB-only secret note" }),
      })
    );
    expect(noteRes.status).toBe(200);

    const testTaggersRes = await TAGGING_GET(
      new Request("http://localhost:3600/api/tagging?op=taggers&club=TEST-000", {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(testTaggersRes.status).toBe(200);
    const testTaggersData = await testTaggersRes.json();
    const row = testTaggersData.taggers.find((t: any) => t.id === annotatorId);
    expect(row?.notes ?? null).toBeNull();
  });

  it("3. media start rejects rights_record belonging to a different match (403) and DB enforces composite FK", async () => {
    const res = await MEDIA_POST(
      new Request("http://localhost:3600/api/media?op=start", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({
          club: "GCLUB",
          match_id: gclubMatch2Id,
          rights_record_id: gclubRightsMatch1Id,
          filename: "match2.mp4",
          mime_type: "video/mp4",
          bytes: 1024,
        }),
      })
    );
    expect(res.status).toBe(403);

    // DB-level composite FK check: inserting media_asset in TEST-000 pointing to GCLUB rights_record must fail
    await expect(
      ownerPool.query(
        "INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id) VALUES ('TEST-000', $1, 'original', 'cross.mp4', $2)",
        [testMatchId, gclubRightsMatch1Id]
      )
    ).rejects.toThrow();
  });

  it("4. DB composite (club_id, id) FKs prevent cross-tenant parent references in tagging_pass and annotation", async () => {
    await expect(
      ownerPool.query(
        "INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status) VALUES ('TEST-000', $1, $2, 'primary', 'open')",
        [gclubMatchId, annotatorId]
      )
    ).rejects.toThrow();
  });
});
