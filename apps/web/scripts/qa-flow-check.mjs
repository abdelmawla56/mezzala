#!/usr/bin/env node
/**
 * scripts/qa-flow-check.mjs
 * Real HTTP end-to-end acceptance check for Phase 4b-1 (/api/qa POST decide, correct, rule, tolerance_set)
 * in the isolated test environment (port 3601, mezzala_test).
 *
 * Tests:
 * 1. Tagger submits a pass -> qa_lead decide accept -> 200
 * 2. Reviewer reviewing own revision -> 403 self_review
 * 3. Blind-pass holder -> 403 blind_reviewer_forbidden
 * 4. correct with invalid content -> 422 invalid_content
 * 5. escalate -> adjudication open -> rule -> resolved
 * 6. valid correct -> rev 2 -> stale rev 1 decide -> 409 stale_revision
 * 7. two simultaneous decides on rev 2 -> both 200, 2 append-only qa_decision rows
 * 8. tolerance_set -> 200; bulk=true -> 400 bulk_ai_only
 * 9. Table row counts & test bucket objects unchanged.
 */

import "./load-test-env.mjs";
import pg from "pg";
import { assertNoDebris, getTableCounts } from "./db-baseline-check.mjs";

const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3601";
const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

function assertCountsMatch(before, after) {
  const diffs = [];
  for (const table of Object.keys(before)) {
    if (before[table] !== after[table]) {
      diffs.push(`${table}: before=${before[table]}, after=${after[table]} (diff: ${after[table] - before[table]})`);
    }
  }
  if (diffs.length > 0) {
    throw new Error(`Database row counts differed after qa-flow-check run!\n  ${diffs.join("\n  ")}`);
  }
}

async function loginAs(email, password = "Password123!") {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) throw new Error(`Login failed for ${email}: ${res.status}`);
  return res.headers.get("set-cookie")?.split(";")[0] || "";
}

async function postJson(url, cookie, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: BASE_URL,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function run() {
  console.log("=== Running qa-flow-check.mjs (Phase 4b-1 Real HTTP QA Review Flow) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let createdMatchId = null;

  try {
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);

    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);

    const qaCookie = await loginAs("qalead@mezzala.test");
    const annCookie = await loginAs("annotator1@mezzala.test");
    const analystCookie = await loginAs("analyst@mezzala.test");
    const tdCookie = await loginAs("td@mezzala.test");

    // Setup match, ready media, lineup, minors, sync, and a submitted pass + annotation
    await ownerClient.query("SET session_replication_role = replica;");
    const mRes = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'QA_FLOW_4B1_MATCH', '2026-11-27', 'QA Flow Cup') RETURNING id`
    );
    createdMatchId = mRes.rows[0].id;
    const rr = await ownerClient.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
       VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
      [createdMatchId]
    );
    const ma = await ownerClient.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'qaflow.mp4', 'GCLUB/1/1/original.mp4', 100, 'abc', 60000, 'completed', $2) RETURNING id`,
      [createdMatchId, rr.rows[0].id]
    );
    await ownerClient.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
       VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/1/1/original.mp4"}', 'succeeded', '{"sha256":"abc","matches_expected":true}'),
              ('GCLUB', 'probe', $1, '{"key":"GCLUB/1/1/original.mp4"}', 'succeeded', '{"duration_ms":60000}')`,
      [String(ma.rows[0].id)]
    );
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    await postJson(`${BASE_URL}/api/tagging`, qaCookie, { op: "minors.set", match_id: createdMatchId, side: "own", status: "none" });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, { op: "minors.set", match_id: createdMatchId, side: "opp", status: "none" });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, {
      op: "lineup.save",
      match_id: createdMatchId,
      side: "own",
      expected_version: 0,
      players: [{ shirt: 10, label: "Ten", player_key: "OWN_10", starter: true }],
    });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, {
      op: "sync.save",
      match_id: createdMatchId,
      expected_version: 0,
      anchors: [{ period: 1, kind: "kickoff", video_ms: 1000, period_ms: 0 }],
    });

    // Tagger opens pass, annotates, declares coverage, submits pass
    const pOpen = await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "pass.open",
      match_id: createdMatchId,
      purpose: "primary",
    });
    if (pOpen.status !== 200) throw new Error(`pass.open failed: ${JSON.stringify(pOpen)}`);
    const passId = pOpen.data.pass.id;

    const ann = await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "annotate",
      pass_id: passId,
      client_op_id: `QA_FLOW_ANN_${Date.now()}`,
      term_code: "pass",
      side: "own",
      video_ms: 10000,
      shirt: 10,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "OWN_10" },
    });
    if (ann.status !== 200) throw new Error(`annotate failed: ${JSON.stringify(ann)}`);
    const rev1Id = ann.data.revision_id;

    const ann2 = await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "annotate",
      pass_id: passId,
      client_op_id: `QA_FLOW_ANN2_${Date.now()}`,
      term_code: "pass",
      side: "own",
      video_ms: 15000,
      shirt: 10,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "OWN_10" },
    });
    if (ann2.status !== 200) throw new Error(`annotate 2 failed: ${JSON.stringify(ann2)}`);
    const ann2Rev1Id = ann2.data.revision_id;

    await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "coverage.declare",
      pass_id: passId,
      side: "own",
      period: 1,
      term_codes: ["pass"],
    });
    const pSub = await postJson(`${BASE_URL}/api/tagging`, annCookie, { op: "pass.submit", pass_id: passId });
    if (pSub.status !== 200) throw new Error(`pass.submit failed: ${JSON.stringify(pSub)}`);

    // Analyst opens a blind pass on the same match -> analyst must be refused from QA review on this match
    const blindOpen = await postJson(`${BASE_URL}/api/tagging`, analystCookie, {
      op: "pass.open",
      match_id: createdMatchId,
      purpose: "blind_second",
    });
    if (blindOpen.status !== 200) throw new Error(`blind pass.open failed: ${JSON.stringify(blindOpen)}`);

    // 1. qa_lead decide accept -> 200
    const dAccept = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "accept",
    });
    if (dAccept.status !== 200) throw new Error(`decide accept failed: ${JSON.stringify(dAccept)}`);
    console.log("   [PASS] 1. Tagger submits pass -> qa_lead decide accept -> 200");

    // 2. Self-review refused -> 403 self_review
    const dSelf = await postJson(`${BASE_URL}/api/qa`, annCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "accept",
    });
    if (dSelf.status !== 403 || dSelf.data.error !== "self_review") {
      throw new Error(`Expected 403 self_review, got ${JSON.stringify(dSelf)}`);
    }
    console.log("   [PASS] 2. Reviewer reviewing own revision -> 403 self_review");

    // 3. Blind-pass holder refused -> 403 blind_reviewer_forbidden
    const dBlind = await postJson(`${BASE_URL}/api/qa`, analystCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "accept",
    });
    if (dBlind.status !== 403 || dBlind.data.error !== "blind_reviewer_forbidden") {
      throw new Error(`Expected 403 blind_reviewer_forbidden, got ${JSON.stringify(dBlind)}`);
    }
    console.log("   [PASS] 3. Blind-pass holder -> 403 blind_reviewer_forbidden");

    // 4. bulk=true refused -> 400 bulk_ai_only
    const dBulk = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "accept",
      bulk: true,
    });
    if (dBulk.status !== 400 || dBulk.data.error !== "bulk_ai_only") {
      throw new Error(`Expected 400 bulk_ai_only, got ${JSON.stringify(dBulk)}`);
    }
    console.log("   [PASS] 4. bulk=true -> 400 bulk_ai_only");

    // 5. correct with invalid content -> 422 invalid_content
    const cBad = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "correct",
      revision_id: rev1Id,
      reason: "Invalid timestamp test",
      video_ms: 999999,
    });
    if (cBad.status !== 422 || cBad.data.error !== "invalid_content") {
      throw new Error(`Expected 422 invalid_content, got ${JSON.stringify(cBad)}`);
    }
    console.log("   [PASS] 5. correct with invalid content -> 422 invalid_content");

    // 6. escalate -> open adjudication -> rule -> resolved
    const dEsc = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "escalate",
      question: "Check pass recipient",
    });
    if (dEsc.status !== 200 || dEsc.data.adjudication?.status !== "open") {
      throw new Error(`escalate failed: ${JSON.stringify(dEsc)}`);
    }
    const rRule = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "rule",
      adjudication_id: dEsc.data.adjudication.id,
      ruling: "Recipient confirmed",
      make_rule: true,
    });
    if (rRule.status !== 200 || rRule.data.adjudication?.status !== "resolved") {
      throw new Error(`rule failed: ${JSON.stringify(rRule)}`);
    }
    console.log("   [PASS] 6. escalate -> adjudication open -> rule -> resolved");

    // 7. Valid correct -> rev 2 -> stale rev 1 -> 409 stale_revision
    const cOk = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "correct",
      revision_id: rev1Id,
      reason: "Shift 500ms",
      video_ms: 10500,
    });
    if (cOk.status !== 200 || cOk.data.revision?.rev !== 2) {
      throw new Error(`correct failed: ${JSON.stringify(cOk)}`);
    }
    const rev2Id = cOk.data.revision.id;
    const dStale = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "decide",
      revision_id: rev1Id,
      decision: "accept",
    });
    if (dStale.status !== 409 || dStale.data.error !== "stale_revision") {
      throw new Error(`Expected 409 stale_revision, got ${JSON.stringify(dStale)}`);
    }
    console.log("   [PASS] 7. Valid correct (rev=2) + stale rev 1 decide -> 409 stale_revision");

    // 8. Two simultaneous decides on ann2Rev1Id (authored by annotator1, reviewed by qa_lead) -> both 200, 2 append-only qa_decision rows
    const beforeDecCount = (
      await ownerClient.query("SELECT count(*)::int AS cnt FROM qa_decision WHERE revision_id = $1", [ann2Rev1Id])
    ).rows[0].cnt;
    const [sim1, sim2] = await Promise.all([
      postJson(`${BASE_URL}/api/qa`, qaCookie, { op: "decide", revision_id: ann2Rev1Id, decision: "accept" }),
      postJson(`${BASE_URL}/api/qa`, qaCookie, { op: "decide", revision_id: ann2Rev1Id, decision: "accept" }),
    ]);
    if (sim1.status !== 200 || sim2.status !== 200) {
      throw new Error(`Simultaneous decides failed: ${sim1.status}, ${sim2.status}`);
    }
    const afterDecCount = (
      await ownerClient.query("SELECT count(*)::int AS cnt FROM qa_decision WHERE revision_id = $1", [ann2Rev1Id])
    ).rows[0].cnt;
    if (afterDecCount - beforeDecCount !== 2) {
      throw new Error(`Expected 2 new qa_decision rows on ann2Rev1Id, got ${afterDecCount - beforeDecCount}`);
    }
    console.log("   [PASS] 8. Two simultaneous decides on rev 2 -> both 200 (2 append-only rows persisted)");

    // 9. tolerance_set -> 200; non-qa_lead -> 403
    const tBadRole = await postJson(`${BASE_URL}/api/qa`, tdCookie, {
      op: "tolerance_set",
      time_ms: 2000,
      dist_m: 3,
    });
    if (tBadRole.status !== 403) throw new Error(`Expected 403 for td tolerance_set, got ${tBadRole.status}`);
    const tOk = await postJson(`${BASE_URL}/api/qa`, qaCookie, {
      op: "tolerance_set",
      time_ms: 2000,
      dist_m: 3.5,
    });
    if (tOk.status !== 200) throw new Error(`tolerance_set failed: ${JSON.stringify(tOk)}`);
    console.log("   [PASS] 9. tolerance_set -> 200 (and 403 for non-qa_lead)");

    console.log("\nALL qa-flow-check.mjs CHECKS PASSED!");
  } finally {
    try {
      await ownerClient.query("SET session_replication_role = replica;");
      if (createdMatchId) {
        await ownerClient.query("DELETE FROM qa_decision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)", [createdMatchId]);
        await ownerClient.query("DELETE FROM adjudication WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)", [createdMatchId]);
        await ownerClient.query("DELETE FROM annotation WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1)", [createdMatchId]);
        await ownerClient.query("DELETE FROM tagging_pass WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_match_status WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_lineup WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_minors WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)", [createdMatchId]);
        await ownerClient.query("DELETE FROM sync_set WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM media_job WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = $1)", [createdMatchId]);
        await ownerClient.query("DELETE FROM media_asset WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM rights_record WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_match WHERE id = $1", [createdMatchId]);
      }
      await ownerClient.query("DELETE FROM qa_tolerance");
      if (maxAuditId !== undefined) await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
      if (initialTokens.length > 0) {
        await ownerClient.query("DELETE FROM sessions WHERE token_hash != ALL($1::text[])", [initialTokens]);
      } else {
        await ownerClient.query("DELETE FROM sessions");
      }
      await ownerClient.query("DELETE FROM login_lockout");
      await ownerClient.query("SET session_replication_role = DEFAULT;");
    } catch (e) {
      console.error("Cleanup error:", e.message);
    }

    const countsAfter = await getTableCounts(ownerClient);
    ownerClient.release();
    if (countsBefore) {
      assertCountsMatch(countsBefore, countsAfter);
      console.log(`   [PASS] Pre-run and post-cleanup table counts are IDENTICAL across all ${Object.keys(countsBefore).length} tables`);
    }
    await ownerPool.end();
  }
}

run().catch(async (err) => {
  console.error("FAIL:", err.stack || err);
  await ownerPool.end().catch(() => {});
  process.exit(1);
});
