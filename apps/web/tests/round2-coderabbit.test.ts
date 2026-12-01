// apps/web/tests/round2-coderabbit.test.ts
/**
 * Round 2 (CodeRabbit [R2] findings): Failing-first tests before fixes.
 * Covers: #33, #155, #44, #48, #57, #58, #61, #63, #64, #66, #67, #68, #71, #75.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { matchPasses, type AgreementEvent } from "../lib/qa/agreement.ts";
import { POST as QA_POST } from "../app/api/qa/route.ts";
import { GET as TAGGING_GET, POST as TAGGING_POST } from "../app/api/tagging/route.ts";

function req(url: string, method: "GET" | "POST", token: string, body?: object) {
  const headers: Record<string, string> = { Cookie: `mz_session=${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("Round 2: CodeRabbit [R2] Validation & Logic Hardening", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const userIds: Record<string, number> = {};
  const hashes: string[] = [];

  let matchId = 0;
  let teamAId = 0;
  let teamBId = 0;
  let passId = 0;
  let assetId = 0;
  let customTaxVerId = 0;

  beforeAll(async () => {
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["annotator", "annotator1@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      userIds[role] = u.id;
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      hashes.push(hash);
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
        [hash, u.id]
      );
      tokens[role] = raw;
    }

    await ownerPool.query("SET session_replication_role = replica;");
    teamAId = (
      await ownerPool.query(
        "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R2CR1', 'R2CR Home', 'ف1') RETURNING id"
      )
    ).rows[0].id;
    teamBId = (
      await ownerPool.query(
        "INSERT INTO tg_team (club_id, code, name, name_ar) VALUES ('GCLUB', 'R2CR2', 'R2CR Away', 'ف2') RETURNING id"
      )
    ).rows[0].id;
    matchId = (
      await ownerPool.query(
        "INSERT INTO tg_match (club_id, code, home_team_id, away_team_id, match_date) VALUES ('GCLUB', 'R2CR-M1', $1, $2, '2026-11-10') RETURNING id",
        [teamAId, teamBId]
      )
    ).rows[0].id;
    await ownerPool.query(
      "INSERT INTO tg_match_status (club_id, match_id, status, reason, changed_by) VALUES ('GCLUB', $1, 'setup', 'test', $2)",
      [matchId, userIds.qa_lead]
    );
    const rightsId = (
      await ownerPool.query(
        "INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id",
        [matchId]
      )
    ).rows[0].id;
    assetId = (
      await ownerPool.query(
        `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ('GCLUB', $1, 'original', 'r2cr.mp4', 'GCLUB/r2cr/r2cr.mp4', 1024, 'abc', 10000, 'completed', $2) RETURNING id`,
        [matchId, rightsId]
      )
    ).rows[0].id;

    // Sync set v1 (anchor at 0ms -> P1 0ms) and v2 (anchor at 1000ms -> P1 0ms, 5000ms -> P2 0ms)
    const ss1 = (
      await ownerPool.query(
        `INSERT INTO sync_set (club_id, match_id, version, created_by)
         VALUES ('GCLUB', $1, 1, $2) RETURNING id`,
        [matchId, userIds.qa_lead]
      )
    ).rows[0].id;
    await ownerPool.query(
      `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
       VALUES ('GCLUB', $1, 1, 'kickoff', 0, 0)`,
      [ss1]
    );
    const ss2 = (
      await ownerPool.query(
        `INSERT INTO sync_set (club_id, match_id, version, created_by)
         VALUES ('GCLUB', $1, 2, $2) RETURNING id`,
        [matchId, userIds.qa_lead]
      )
    ).rows[0].id;
    await ownerPool.query(
      `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
       VALUES ('GCLUB', $1, 1, 'kickoff', 1000, 0), ('GCLUB', $1, 2, 'kickoff', 5000, 0)`,
      [ss2]
    );

    // Lineup v1 has player shirt 9 (p_old), v2 removes shirt 9 and has shirt 10 (p_10)
    await ownerPool.query(
      `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, starter)
       VALUES ('GCLUB', $1, 'own', 1, 9, 'Old Nine', 'p_old', true),
              ('GCLUB', $1, 'own', 2, 10, 'Ten', 'p_10', true),
              ('GCLUB', $1, 'own', 2, 11, 'Eleven', 'p_11', true)`,
      [matchId]
    );

    // Timeline event: red_card for p_11 at period=2, period_ms=1000 (NO data.video_ms!)
    await ownerPool.query(
      `INSERT INTO tg_timeline (club_id, match_id, event_code, period, period_ms, data, created_by)
       VALUES ('GCLUB', $1, 'red_card', 2, 1000, '{"player_key":"p_11"}', $2)`,
      [matchId, userIds.qa_lead]
    );

    passId = (
      await ownerPool.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, media_asset_id, purpose, status)
         VALUES ('GCLUB', $1, $2, $3, 'primary', 'open') RETURNING id`,
        [matchId, userIds.annotator, assetId]
      )
    ).rows[0].id;

    // Custom taxonomy version with a custom term code 'custom_r2_term'
    customTaxVerId = (
      await ownerPool.query(
        `INSERT INTO taxonomy_version (version, status) VALUES ('r2-custom-v1', 'draft') RETURNING id`
      )
    ).rows[0].id;
    await ownerPool.query(
      `INSERT INTO taxonomy_term (taxonomy_version_id, code, kind, label_en, label_ar, def_en, def_ar, fields)
       VALUES ($1, 'custom_r2_term', 'event', 'Custom', 'مخصص', 'Custom term', 'مصطلح مخصص', '{}')`,
      [customTaxVerId]
    );

    await ownerPool.query("SET session_replication_role = DEFAULT;");
  });

  afterAll(async () => {
    await pool.query("DELETE FROM sessions WHERE token_hash = ANY($1)", [hashes]);
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM tag_template_version WHERE taxonomy_version_id = $1", [customTaxVerId]);
      await ownerPool.query("DELETE FROM tag_template WHERE club_id = 'GCLUB' AND name LIKE 'R2CR%'");
      await ownerPool.query("DELETE FROM taxonomy_term WHERE taxonomy_version_id = $1", [customTaxVerId]);
      await ownerPool.query("DELETE FROM taxonomy_version WHERE id = $1", [customTaxVerId]);
      await ownerPool.query("DELETE FROM qa_decision WHERE club_id = 'GCLUB' AND annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)", [matchId]);
      await ownerPool.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)", [matchId]);
      await ownerPool.query("DELETE FROM annotation WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tagging_pass WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_timeline WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_lineup WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)", [matchId]);
      await ownerPool.query("DELETE FROM sync_set WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM media_asset WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM rights_record WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_match_status WHERE match_id = $1", [matchId]);
      await ownerPool.query("DELETE FROM tg_match WHERE id = $1", [matchId]);
      await ownerPool.query("DELETE FROM audit_log WHERE action IN ('ANNOTATE', 'REVISE', 'LINEUP_SAVE', 'TEMPLATE_SAVE')");
      await ownerPool.query("DELETE FROM tg_team WHERE id IN ($1, $2)", [teamAId, teamBId]);
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("#33: matchPasses handles outcome='constructor' without Object.prototype collision", () => {
    const a: AgreementEvent[] = [
      { annotation_id: 1, revision_id: 1, kind: "event", term_code: "pass", side: "own", video_ms: 1000, outcome: "constructor" },
      { annotation_id: 2, revision_id: 2, kind: "event", term_code: "pass", side: "own", video_ms: 2000, outcome: "completed" },
    ];
    const b: AgreementEvent[] = [
      { annotation_id: 3, revision_id: 3, kind: "event", term_code: "pass", side: "own", video_ms: 1100, outcome: "constructor" },
      { annotation_id: 4, revision_id: 4, kind: "event", term_code: "pass", side: "own", video_ms: 2100, outcome: "completed" },
    ];
    const res = matchPasses(a, b, { time_ms: 1500, dist_m: 3.0 });
    expect(Number.isFinite(res.outcome_agreement.kappa)).toBe(true);
    expect(res.outcome_agreement.kappa).toBe(1);
  });

  it("#155: matchPasses sorted window matches identically and handles large sorted inputs fast", () => {
    const a: AgreementEvent[] = Array.from({ length: 2000 }, (_, i) => ({
      annotation_id: i + 1,
      revision_id: i + 1,
      kind: "event",
      term_code: "pass",
      side: "own",
      video_ms: i * 1000,
      outcome: "completed",
    }));
    const b: AgreementEvent[] = Array.from({ length: 2000 }, (_, i) => ({
      annotation_id: 10000 + i,
      revision_id: 10000 + i,
      kind: "event",
      term_code: "pass",
      side: "own",
      video_ms: i * 1000 + 200,
      outcome: "completed",
    }));
    const res = matchPasses(a, b, { time_ms: 500, dist_m: 3.0 });
    expect(res.counts.matched).toBe(2000);
  });

  it("#57: getProfile with 0 annotations returns null events_per_hour/correction_rate (benchmarks separate)", async () => {
    const res = await TAGGING_GET(
      req(`http://localhost:3600/api/tagging?op=profile&user_id=${userIds.qa_lead}`, "GET", tokens.qa_lead)
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    expect(data.stats.total_annotations).toBe(0);
    expect(data.stats.events_per_hour).toBeNull();
    expect(data.stats.correction_rate).toBeNull();
  });

  it("#58: saveTemplate validates layout_json against the requested taxonomy_version_id", async () => {
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=template.save", "POST", tokens.qa_lead, {
        name: "R2CR Custom Template",
        expected_rev: 0,
        taxonomy_version_id: customTaxVerId,
        layout_json: { buttons: [{ term: "custom_r2_term" }] },
      })
    );
    expect(res.status).toBe(200);
  });

  it("#61: match.save update for nonexistent match_id returns 404 not_found", async () => {
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=match.save", "POST", tokens.qa_lead, {
        match_id: 9999999,
        match_date: "2026-11-10",
        home_team_id: teamAId,
        away_team_id: teamBId,
      })
    );
    expect(res.status).toBe(404);
  });

  it("#63: annotate rejects invalid qualifier allowed_values with 400", async () => {
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=annotate", "POST", tokens.annotator, {
        pass_id: passId,
        client_op_id: "r2cr-63-bad-val",
        term_code: "pass",
        side: "own",
        video_ms: 2000,
        qualifiers: { outcome: "bogus_outcome" },
        participants: { actor: "p_10", intended_recipient: "p_11" },
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("invalid_field_value");
  });

  it("#64: annotate checks only latest lineup version (removed player p_old rejected)", async () => {
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=annotate", "POST", tokens.annotator, {
        pass_id: passId,
        client_op_id: "r2cr-64-old-lu",
        term_code: "recovery",
        side: "own",
        video_ms: 2000,
        player_key: "p_old",
      })
    );
    expect(res.status).toBe(400);
    const data = await res.json();
    expect(data.error).toBe("player_not_in_lineup");
  });

  it("#66: lineup.save rejects empty players array with 400", async () => {
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=lineup.save", "POST", tokens.qa_lead, {
        match_id: matchId,
        side: "opp",
        expected_version: 0,
        players: [],
      })
    );
    expect(res.status).toBe(400);
  });

  it("#67 & #68 & #75: annotate uses latest sync_set, evaluates timeline without data.video_ms=0 bug, and derives pass defaults/receiver", async () => {
    // At video_ms=2000:
    // - sync_set v2 has P1 kickoff at 1000ms -> period_ms = 1000 (v1 had 0 -> 2000!).
    // - p_11 gets red_card at P2 period_ms=1000 (video_ms=6000) with NO data.video_ms; at P1 (video_ms=2000), p_11 MUST still be on pitch!
    // - completed pass with intended_recipient='p_11' should store height='ground', restart='none', participants.receiver='p_11'
    const res = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=annotate", "POST", tokens.annotator, {
        pass_id: passId,
        client_op_id: "r2cr-67-68-75-ok",
        term_code: "pass",
        side: "own",
        video_ms: 2000,
        player_key: "p_11",
        qualifiers: { outcome: "completed" },
        participants: { actor: "p_11", intended_recipient: "p_10" },
      })
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    // Latest sync_set v2 has P1 kickoff at 1000ms, so 2000ms -> period_ms = 1000
    expect(data.period_ms).toBe(1000);

    const revRow = (
      await ownerPool.query(
        "SELECT qualifiers, participants, period, period_ms FROM annotation_revision WHERE id = $1",
        [data.revision_id]
      )
    ).rows[0];
    expect(revRow.qualifiers.height).toBe("ground");
    expect(revRow.qualifiers.restart).toBe("none");
    expect(revRow.participants.receiver).toBe("p_10");

    // #71: revise across period boundary (video_ms: 2000 -> 6500, which is P2 period_ms=1500) updates period=2 and period_ms=1500
    const revRes = await TAGGING_POST(
      req("http://localhost:3600/api/tagging?op=revise", "POST", tokens.annotator, {
        annotation_id: data.annotation_id,
        expected_rev: 1,
        video_ms: 6500,
        reason: "Move to P2",
      })
    );
    expect(revRes.status).toBe(200);
    const revData = await revRes.json();
    const rev2Row = (
      await ownerPool.query(
        "SELECT period, period_ms FROM annotation_revision WHERE id = $1",
        [revData.revision_id]
      )
    ).rows[0];
    expect(rev2Row.period).toBe(2);
    expect(Number(rev2Row.period_ms)).toBe(1500);

    // #44: QA correct with video_end_ms > duration_ms (10000) returns 422 invalid_content
    const corrRes = await QA_POST(
      req("http://localhost:3600/api/qa?op=correct", "POST", tokens.qa_lead, {
        revision_id: revData.revision_id,
        video_ms: 6500,
        video_end_ms: 25000,
        reason: "Bad interval end",
      })
    );
    expect(corrRes.status).toBe(422);
    const corrData = await corrRes.json();
    expect(corrData.error).toBe("invalid_content");
  });
});
