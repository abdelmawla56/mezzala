// apps/web/tests/round1d-review-integrity.test.ts
/**
 * Round 1d: Failing-first tests for Blind Review & Review Integrity findings.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { GET as QA_GET, POST as QA_POST } from "../app/api/qa/route.ts";
import { GET as TAGGING_GET, POST as TAGGING_POST } from "../app/api/tagging/route.ts";
import { checkContent } from "../lib/qa/store.ts";
import { withTenant } from "../lib/db/with-tenant.ts";

describe("Round 1d: Blind Review & Review Integrity", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};
  const createdSessionHashes: string[] = [];

  let matchId = 0;
  let primaryPassId = 0;
  let blindPassId = 0;
  let primaryAnnId = 0;
  let primaryRev1Id = 0;
  let primaryRev2Id = 0;
  let blindAnnId = 0;
  let blindRevId = 0;
  let primaryAdjId = 0;
  let rightsId = 0;

  beforeAll(async () => {
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["annotator", "annotator1@mezzala.test"],
      ["analyst", "analyst@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      userIds[role] = u.id;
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
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1DH', 'R1d Home', 'فريق 1') RETURNING id"
    )).rows[0].id;
    const t2 = (await ownerPool.query(
      "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R1DA', 'R1d Away', 'فريق 2') RETURNING id"
    )).rows[0].id;
    matchId = (await ownerPool.query(
      "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'R1D-M1', $1, $2, '2026-10-15') RETURNING id",
      [t1, t2]
    )).rows[0].id;

    rightsId = (await ownerPool.query(
      "INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id",
      [matchId]
    )).rows[0].id;

    await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'r1d.mp4', 'GCLUB/r1d/original.mp4', 60000, 'completed', $2)`,
      [matchId, rightsId]
    );

    const ssId = (await ownerPool.query(
      "INSERT INTO sync_set (club_id, match_id, version, created_by) VALUES ('GCLUB', $1, 1, $2) RETURNING id",
      [matchId, userIds.qa_lead]
    )).rows[0].id;
    await ownerPool.query(
      "INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms) VALUES ('GCLUB', $1, 1, 'kickoff', 10000, 0)",
      [ssId]
    );

    // Primary pass by analyst; blind_second pass by annotator
    primaryPassId = (await ownerPool.query(
      "INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status) VALUES ('GCLUB', $1, $2, 'primary', 'open') RETURNING id",
      [matchId, userIds.analyst]
    )).rows[0].id;
    blindPassId = (await ownerPool.query(
      "INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status) VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open') RETURNING id",
      [matchId, userIds.annotator]
    )).rows[0].id;

    // Primary annotation created by analyst (rev 1 by analyst, rev 2 corrected by qa_lead)
    primaryAnnId = (await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
       VALUES ('GCLUB', $1, $2, 'event', 'human', 'r1d-prim-1', $3) RETURNING id`,
      [matchId, primaryPassId, userIds.analyst]
    )).rows[0].id;
    primaryRev1Id = (await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, created_by)
       VALUES ('GCLUB', $1, 1, 'active', 'recovery', 'own', 15000, 1, 5000, $2) RETURNING id`,
      [primaryAnnId, userIds.analyst]
    )).rows[0].id;
    primaryRev2Id = (await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, created_by, supersedes)
       VALUES ('GCLUB', $1, 2, 'active', 'recovery', 'own', 15000, 1, 5000, $2, $3) RETURNING id`,
      [primaryAnnId, userIds.qa_lead, primaryRev1Id]
    )).rows[0].id;

    // Blind annotation created by annotator before kickoff (video_ms = 5000 -> derive() is null)
    blindAnnId = (await ownerPool.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
       VALUES ('GCLUB', $1, $2, 'event', 'human', 'r1d-blind-1', $3) RETURNING id`,
      [matchId, blindPassId, userIds.annotator]
    )).rows[0].id;
    blindRevId = (await ownerPool.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, created_by)
       VALUES ('GCLUB', $1, 1, 'active', 'recovery', 'own', 5000, 1, NULL, $2) RETURNING id`,
      [blindAnnId, userIds.annotator]
    )).rows[0].id;

    // Open adjudication on primaryAnnId (opposing pass)
    primaryAdjId = (await ownerPool.query(
      `INSERT INTO adjudication (club_id, match_id, annotation_ids, question, status)
       VALUES ('GCLUB', $1, $2, 'Secret opposing pass question?', 'open') RETURNING id`,
      [matchId, [primaryAnnId]]
    )).rows[0].id;
  });

  afterAll(async () => {
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionHashes]);
      await ownerPool.query("DELETE FROM adjudication WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM qa_decision WHERE annotation_id IN ($1, $2)", [primaryAnnId, blindAnnId]);
      await ownerPool.query("DELETE FROM annotation_revision WHERE annotation_id IN ($1, $2)", [primaryAnnId, blindAnnId]);
      await ownerPool.query("DELETE FROM annotation WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tagging_pass WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)", [matchId]);
      await ownerPool.query("DELETE FROM sync_set WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM media_asset WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM rights_record WHERE id = $1", [rightsId]);
      await ownerPool.query("DELETE FROM match_signoff WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM audit_log WHERE action IN ('ANNOTATE', 'REVISE', 'QA_SIGN')");
      await ownerPool.query("DELETE FROM tg_match WHERE id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_team WHERE code IN ('R1DH', 'R1DA')");
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("1. blind-pass holder cannot see opposing pass adjudication questions or annotation_ids in getQaAdjudications", async () => {
    const res = await QA_GET(
      new Request(`http://localhost:3600/api/qa?op=adjudications&match_id=${matchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.annotator}` },
      })
    );
    expect(res.status).toBe(200);
    const rows = await res.json();
    const leaked = rows.find((r: any) => r.id === primaryAdjId);
    expect(leaked).toBeUndefined();
  });

  it("2. annotation replay lookup (client_op_id) verifies pass exists and belongs to requester (403/404, not 200)", async () => {
    const res = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=annotate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.annotator}` },
        body: JSON.stringify({
          pass_id: primaryPassId, // owned by analyst, NOT annotator
          client_op_id: "r1d-prim-1",
          term_code: "recovery",
          side: "own",
          video_ms: 15000,
        }),
      })
    );
    expect(res.status).toBe(403);
  });

  it("3. isOwn in getQaItem comes from revision's created_by, not annotation's author", async () => {
    const res = await QA_GET(
      new Request(`http://localhost:3600/api/qa?op=item&id=${primaryAnnId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.analyst}` },
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const rev1 = data.revisions.find((r: any) => r.id === primaryRev1Id);
    const rev2 = data.revisions.find((r: any) => r.id === primaryRev2Id);
    expect(rev1.isOwn).toBe(true); // rev1 created_by analyst
    expect(rev2.isOwn).toBe(false); // rev2 created_by qa_lead, NOT analyst
  });

  it("4. getQaQueue returns only each annotation's LATEST revision (not superseded rev 1)", async () => {
    const res = await QA_GET(
      new Request(`http://localhost:3600/api/qa?op=queue&match_id=${matchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const allItems = Object.values(data.tiers || {}).flat() as any[];
    const revIdsForPrimary = allItems.filter((i) => i.annotation_id === primaryAnnId).map((i) => i.revision_id);
    expect(revIdsForPrimary).not.toContain(primaryRev1Id);
  });

  it("5. checkContent validates participant:<role> requirements (take_on needs opponent, pass needs intended_recipient)", async () => {
    await withTenant(pool, "GCLUB", async (c) => {
      const pMissingOpp = await checkContent(c, "GCLUB", matchId, {
        term_code: "take_on",
        side: "own",
        video_ms: 15000,
        qualifiers: { outcome: "success" },
        participants: {},
      });
      expect(pMissingOpp.some((p) => p.code === "missing_required_field")).toBe(true);

      const pWithOpp = await checkContent(c, "GCLUB", matchId, {
        term_code: "take_on",
        side: "own",
        video_ms: 15000,
        qualifiers: { outcome: "success" },
        participants: { opponent: "opp-7" },
      });
      expect(pWithOpp.some((p) => p.code === "missing_required_field")).toBe(false);
    });
  });

  it("6. annotate rejects unknown term_code (400)", async () => {
    const res = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=annotate", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.analyst}` },
        body: JSON.stringify({
          pass_id: primaryPassId,
          client_op_id: "r1d-bad-term",
          term_code: "not_a_real_term",
          side: "own",
          video_ms: 15000,
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("7. revise re-validates capture time when video_ms changes (rejects > duration_ms)", async () => {
    const res = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=revise", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.annotator}` },
        body: JSON.stringify({
          annotation_id: blindAnnId,
          expected_rev: 1,
          reason: "shift timestamp past video end",
          video_ms: 999999,
        }),
      })
    );
    expect(res.status).toBe(400);
  });

  it("8. derive() null stays null in getAnnotations (before kickoff)", async () => {
    const res = await TAGGING_GET(
      new Request(`http://localhost:3600/api/tagging?op=annotations&match=${matchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.annotator}` },
      })
    );
    expect(res.status).toBe(200);
    const rows = await res.json();
    const blindRow = rows.find((r: any) => r.annotation_id === blindAnnId);
    expect(blindRow).toBeTruthy();
    expect(blindRow.period_ms).toBeNull();
  });

  it("9. can_sign is false when match is already signed", async () => {
    await ownerPool.query(
      "INSERT INTO match_signoff (club_id, match_id, action, scope, signed_by) VALUES ('GCLUB', $1, 'sign', 'all', $2)",
      [matchId, userIds.qa_lead]
    );
    const res = await QA_GET(
      new Request(`http://localhost:3600/api/qa?op=signoff&match_id=${matchId}`, {
        method: "GET",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.can_sign).toBe(false);
  });
});
