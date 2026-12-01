#!/usr/bin/env node
/**
 * scripts/qa-signoff-check.mjs
 * Real HTTP end-to-end acceptance check for Phase 4b-2
 * (/api/qa POST counting_assign, agreement, sign, reopen, freeze, policy_propose, policy_sign)
 * in the isolated test environment (port 3601, mezzala_test).
 *
 * Leaves all 56 database table counts unchanged.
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
    throw new Error(`Database row counts differed after qa-signoff-check run!\n  ${diffs.join("\n  ")}`);
  }
}

function assert(cond, msg) {
  if (!cond) throw new Error(`Assertion failed: ${msg}`);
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
  console.log("=== Running qa-signoff-check.mjs (Phase 4b-2 Real HTTP Signoff & Freeze Flow) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let createdMatchId = null;
  let createdTeamIds = [];
  let createdPendingId = null;
  let createdPolicyId = null;

  try {
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);

    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);

    const qaCookie = await loginAs("qalead@mezzala.test");
    const adminCookie = await loginAs("admin@mezzala.test");
    const annCookie = await loginAs("annotator1@mezzala.test");
    const analystCookie = await loginAs("analyst@mezzala.test");

    // 1. Setup teams & match
    const ts = Date.now();
    const t1 = await postJson(`${BASE_URL}/api/tagging?op=team.add`, qaCookie, {
      code: `SO_H_${ts}`,
      name: "Signoff Home FC",
      name_ar: "فريق التوقيع المضيف",
      is_tenant_team: true,
    });
    assert(t1.status === 200, `team.add 1 failed: ${JSON.stringify(t1)}`);
    createdTeamIds.push(t1.data.id);

    const t2 = await postJson(`${BASE_URL}/api/tagging?op=team.add`, qaCookie, {
      code: `SO_A_${ts}`,
      name: "Signoff Away FC",
      name_ar: "فريق التوقيع الضيف",
      is_tenant_team: false,
    });
    assert(t2.status === 200, `team.add 2 failed: ${JSON.stringify(t2)}`);
    createdTeamIds.push(t2.data.id);

    const mRes = await postJson(`${BASE_URL}/api/tagging?op=match.save`, qaCookie, {
      code: `QA_SIGNOFF_FLOW_${ts}`,
      match_date: "2026-11-27",
      competition: "Signoff Cup",
      home_team_id: t1.data.id,
      away_team_id: t2.data.id,
      force: true,
    });
    assert(mRes.status === 200, `match.save failed: ${JSON.stringify(mRes)}`);
    createdMatchId = mRes.data.id;

    // Minors + Media + rights + Lineup + Sync
    assert(
      (await postJson(`${BASE_URL}/api/tagging?op=minors.set`, qaCookie, { match_id: createdMatchId, side: "own", status: "none" })).status === 200,
      "minors.set own failed"
    );
    assert(
      (await postJson(`${BASE_URL}/api/tagging?op=minors.set`, qaCookie, { match_id: createdMatchId, side: "opp", status: "none" })).status === 200,
      "minors.set opp failed"
    );

    const rr = await ownerClient.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
       VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
      [createdMatchId]
    );
    const ma = await ownerClient.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'signoff.mp4', 'GCLUB/signoff/original.mp4', 100, 'abc', 120000, 'completed', $2) RETURNING id`,
      [createdMatchId, rr.rows[0].id]
    );
    await ownerClient.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
       VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/signoff/original.mp4"}', 'succeeded', '{"sha256":"abc","matches_expected":true}'),
              ('GCLUB', 'probe', $1, '{"key":"GCLUB/signoff/original.mp4"}', 'succeeded', '{"duration_ms":120000}')`,
      [String(ma.rows[0].id)]
    );

    const luRes = await postJson(`${BASE_URL}/api/tagging?op=lineup.save`, qaCookie, {
      match_id: createdMatchId,
      side: "own",
      expected_version: 0,
      players: [{ shirt: 10, label: "Ten", player_key: "OWN_10", starter: true }],
    });
    assert(luRes.status === 200, `lineup.save failed: ${JSON.stringify(luRes)}`);

    const syncRes = await postJson(`${BASE_URL}/api/tagging?op=sync.save`, qaCookie, {
      match_id: createdMatchId,
      expected_version: 0,
      anchors: [{ period: 1, kind: "kickoff", video_ms: 1000, period_ms: 0 }],
    });
    assert(syncRes.status === 200, `sync.save failed: ${JSON.stringify(syncRes)}`);

    // 2. Open two passes & annotate one event in each
    const p1 = await postJson(`${BASE_URL}/api/tagging?op=pass.open`, annCookie, {
      match_id: createdMatchId,
      purpose: "primary",
      blind_mode: false,
    });
    assert(p1.status === 200, `pass.open 1 failed: ${JSON.stringify(p1)}`);
    const pass1Id = p1.data.pass.id;

    const p2 = await postJson(`${BASE_URL}/api/tagging?op=pass.open`, analystCookie, {
      match_id: createdMatchId,
      purpose: "primary",
      blind_mode: false,
    });
    assert(p2.status === 200, `pass.open 2 failed: ${JSON.stringify(p2)}`);
    const pass2Id = p2.data.pass.id;

    const a1 = await postJson(`${BASE_URL}/api/tagging?op=annotate`, annCookie, {
      pass_id: pass1Id,
      term_code: "pass",
      side: "own",
      video_ms: 5000,
      shirt: 10,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "OWN_10" },
      client_op_id: "signoff-flow-a1",
    });
    assert(a1.status === 200, `annotate 1 failed: ${JSON.stringify(a1)}`);
    const rev1Id = a1.data.revision_id || a1.data.revision?.id;

    const a2 = await postJson(`${BASE_URL}/api/tagging?op=annotate`, analystCookie, {
      pass_id: pass2Id,
      term_code: "pass",
      side: "own",
      video_ms: 5300,
      shirt: 10,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "OWN_10" },
      client_op_id: "signoff-flow-a2",
    });
    assert(a2.status === 200, `annotate 2 failed: ${JSON.stringify(a2)}`);

    // 3. sign refused -> passes_submitted, coverage_declared, counting_assigned, queue_empty
    const s1 = await postJson(`${BASE_URL}/api/qa?op=sign`, qaCookie, { match_id: createdMatchId });
    assert(s1.status === 409, `Expected 409 signoff_blocked, got ${s1.status}`);
    const codes1 = s1.data.problems.map((p) => p.code);
    assert(codes1.includes("passes_submitted"), "Expected passes_submitted in problems");
    assert(codes1.includes("coverage_declared"), "Expected coverage_declared in problems");
    assert(codes1.includes("counting_assigned"), "Expected counting_assigned in problems");
    assert(codes1.includes("queue_empty"), "Expected queue_empty in problems");

    // 4. Declare coverage & submit both passes
    assert(
      (
        await postJson(`${BASE_URL}/api/tagging?op=coverage.declare`, annCookie, {
          pass_id: pass1Id,
          side: "own",
          period: 1,
          term_codes: ["pass"],
        })
      ).status === 200,
      "coverage.declare 1 failed"
    );
    assert(
      (
        await postJson(`${BASE_URL}/api/tagging?op=coverage.declare`, analystCookie, {
          pass_id: pass2Id,
          side: "own",
          period: 1,
          term_codes: ["pass"],
        })
      ).status === 200,
      "coverage.declare 2 failed"
    );
    assert((await postJson(`${BASE_URL}/api/tagging?op=pass.submit`, annCookie, { pass_id: pass1Id })).status === 200, "submit 1 failed");
    assert((await postJson(`${BASE_URL}/api/tagging?op=pass.submit`, analystCookie, { pass_id: pass2Id })).status === 200, "submit 2 failed");

    // 5. Assign counting pass
    const ca = await postJson(`${BASE_URL}/api/qa?op=counting_assign`, qaCookie, {
      match_id: createdMatchId,
      side: "own",
      period: 1,
      term_code: "pass",
      pass_id: pass1Id,
    });
    assert(ca.status === 200, `counting_assign failed: ${JSON.stringify(ca)}`);

    // 6. Escalate -> adjudication open -> rule -> closed -> accept
    const esc = await postJson(`${BASE_URL}/api/qa?op=decide`, qaCookie, {
      revision_id: rev1Id,
      decision: "escalate",
      question: "Confirm outcome?",
    });
    assert(esc.status === 200, `escalate failed: ${JSON.stringify(esc)}`);
    const adjId = esc.data.adjudication.id;

    const ruleRes = await postJson(`${BASE_URL}/api/qa?op=rule`, qaCookie, {
      adjudication_id: adjId,
      ruling: "Confirmed complete",
    });
    assert(ruleRes.status === 200, `rule failed: ${JSON.stringify(ruleRes)}`);

    const acc = await postJson(`${BASE_URL}/api/qa?op=decide`, qaCookie, {
      revision_id: rev1Id,
      decision: "accept",
    });
    assert(acc.status === 200, `accept failed: ${JSON.stringify(acc)}`);

    // 7. Policy propose (admin) + sign (qa_lead)
    const prop = await postJson(`${BASE_URL}/api/qa?op=policy_propose`, adminCookie, { rate: 0.3, kind: "all" });
    assert(prop.status === 200, `policy_propose failed: ${JSON.stringify(prop)}`);
    createdPendingId = prop.data.pending.id;

    const psign = await postJson(`${BASE_URL}/api/qa?op=policy_sign`, qaCookie, { pending_id: createdPendingId });
    assert(psign.status === 200, `policy_sign failed: ${JSON.stringify(psign)}`);
    createdPolicyId = psign.data.policy.id;

    // 8. Agreement run (human vs human)
    const agr = await postJson(`${BASE_URL}/api/qa?op=agreement`, qaCookie, {
      match_id: createdMatchId,
      pass_a_id: pass1Id,
      pass_b_id: pass2Id,
    });
    assert(agr.status === 200, `agreement failed: ${JSON.stringify(agr)}`);
    assert(agr.data.agreement_run.results.counts.matched === 1, "Expected 1 matched event");

    // 9. Sign succeeds (even without minors_declared)
    const sOk = await postJson(`${BASE_URL}/api/qa?op=sign`, qaCookie, { match_id: createdMatchId });
    assert(sOk.status === 200, `sign failed: ${JSON.stringify(sOk)}`);

    // 10. Annotate refused while signed
    const annRefused = await postJson(`${BASE_URL}/api/tagging?op=annotate`, annCookie, {
      pass_id: pass1Id,
      term_code: "pass",
      side: "own",
      video_ms: 6000,
      qualifiers: { outcome: "completed" },
      participants: { actor: "OWN_10", intended_recipient: "OWN_10" },
      client_op_id: "signoff-flow-refused",
    });
    assert(annRefused.status === 400, `Expected 400 after sign, got ${annRefused.status}`);

    // 11. Reopen without reason refused -> with reason succeeds
    assert((await postJson(`${BASE_URL}/api/qa?op=reopen`, qaCookie, { match_id: createdMatchId })).status === 400, "reopen without reason must be 400");
    assert((await postJson(`${BASE_URL}/api/qa?op=reopen`, qaCookie, { match_id: createdMatchId, reason: "Adjust timing" })).status === 200, "reopen failed");

    // 12. QA correct allowed -> freeze twice identical -> correct again -> freeze different
    const corr1 = await postJson(`${BASE_URL}/api/qa?op=correct`, qaCookie, {
      revision_id: rev1Id,
      reason: "Shift +100ms",
      video_ms: 5100,
    });
    assert(corr1.status === 200, `correct 1 failed: ${JSON.stringify(corr1)}`);
    const rev2Id = corr1.data.revision.id;

    const f1 = await postJson(`${BASE_URL}/api/qa?op=freeze`, qaCookie, { match_id: createdMatchId });
    assert(f1.status === 200, `freeze 1 failed: ${JSON.stringify(f1)}`);
    const f2 = await postJson(`${BASE_URL}/api/qa?op=freeze`, qaCookie, { match_id: createdMatchId });
    assert(f2.status === 200, `freeze 2 failed: ${JSON.stringify(f2)}`);
    assert(f1.data.snapshot.content_sha256 === f2.data.snapshot.content_sha256, "Freeze must be reproducible");

    const corr2 = await postJson(`${BASE_URL}/api/qa?op=correct`, analystCookie, {
      revision_id: rev2Id,
      reason: "Shift +50ms",
      video_ms: 5150,
    });
    assert(corr2.status === 200, `correct 2 failed: ${JSON.stringify(corr2)}`);

    const f3 = await postJson(`${BASE_URL}/api/qa?op=freeze`, qaCookie, { match_id: createdMatchId });
    assert(f3.status === 200, `freeze 3 failed: ${JSON.stringify(f3)}`);
    assert(f3.data.snapshot.content_sha256 !== f1.data.snapshot.content_sha256, "Freeze hash must change after correction");

    console.log("  All Phase 4b-2 real HTTP assertions PASSED.");
  } finally {
    try {
      await ownerClient.query("SET session_replication_role = replica;");
      if (createdMatchId) {
        await ownerClient.query("DELETE FROM event_snapshot WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM match_signoff WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM agreement_run WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM counting_assignment WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM adjudication WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_match_status WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query(
          "DELETE FROM qa_decision WHERE annotation_id IN (SELECT id FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1))",
          [createdMatchId]
        );
        await ownerClient.query(
          "DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1))",
          [createdMatchId]
        );
        await ownerClient.query(
          "DELETE FROM annotation WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1)",
          [createdMatchId]
        );
        await ownerClient.query(
          "DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1)",
          [createdMatchId]
        );
        await ownerClient.query("DELETE FROM tagging_pass WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query(
          "DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)",
          [createdMatchId]
        );
        await ownerClient.query("DELETE FROM sync_set WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_lineup WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_minors WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query(
          "DELETE FROM media_job WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = $1)",
          [createdMatchId]
        );
        await ownerClient.query("DELETE FROM media_asset WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM rights_record WHERE match_id = $1", [createdMatchId]);
        await ownerClient.query("DELETE FROM tg_match WHERE id = $1", [createdMatchId]);
      }
      if (createdTeamIds.length > 0) {
        await ownerClient.query("DELETE FROM tg_team WHERE id = ANY($1::int[])", [createdTeamIds]);
      }
      if (createdPolicyId) {
        await ownerClient.query("DELETE FROM qa_sample_policy WHERE id = $1", [createdPolicyId]);
      }
      if (createdPendingId) {
        await ownerClient.query("DELETE FROM qa_pending_signature WHERE id = $1", [createdPendingId]);
      }
      if (maxAuditId !== undefined) {
        await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
      }
      await ownerClient.query("DELETE FROM sessions WHERE NOT (token_hash = ANY($1::text[]))", [initialTokens]);
      await ownerClient.query("DELETE FROM login_lockout");
      await ownerClient.query("SET session_replication_role = DEFAULT;");

      const countsAfter = await getTableCounts(ownerClient);
      assertCountsMatch(countsBefore, countsAfter);
      console.log("  Database table counts verified identical (0 diff).");
    } finally {
      ownerClient.release();
      await ownerPool.end();
    }
  }
}

run().catch((err) => {
  console.error("qa-signoff-check FAILED:", err);
  process.exit(1);
});
