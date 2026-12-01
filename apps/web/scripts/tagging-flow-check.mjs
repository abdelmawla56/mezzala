#!/usr/bin/env node
/**
 * scripts/tagging-flow-check.mjs
 * End-to-end acceptance check for Phase 3b and 3c tagging flows via real HTTP:
 *
 * 1. Setup flow:
 *    team.add -> match.save -> lineup.save -> minors.set -> sync.save -> timeline.add -> direction.set
 * 2. Pass flow:
 *    pass.open -> annotate -> annotate again with same client_op_id (idempotent, 1 row) ->
 *    revise -> withdraw -> coverage.declare -> pass.submit (match transitions to in_review)
 * 3. Refusal for each pass.open precondition (Pack §2.3):
 *    - role
 *    - match_signed
 *    - taxonomy_not_frozen
 *    - minors_undeclared
 *    - lineup_missing
 *    - media_missing
 *    - kickoff_unsynced
 *    - user_has_open_pass
 *    - cannot_hold_primary_and_blind
 * 4. Role refusals for every POST op (20 operations):
 *    match.save, team.add, lineup.save, minors.set, timeline.add, timeline.withdraw,
 *    direction.set, sync.save, pass.open, annotate, revise, coverage.declare,
 *    pass.submit, pass.abandon, template.save, taxonomy.freeze, invite, assign,
 *    unassign, profile.note
 * 5. Database row count invariance:
 *    Records counts across all tables before and asserts identical counts afterwards.
 */

import "./load-test-env.mjs";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertNoDebris } from "./db-baseline-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, "../.env.test.local");

function loadEnv(filePath) {
  if (!existsSync(filePath)) throw new Error(`Missing .env.local at ${filePath}`);
  const lines = readFileSync(filePath, "utf8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (!process.env[key]) process.env[key] = val;
  }
}

loadEnv(envPath);
const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3600";
const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

async function getTableCounts(client) {
  const { rows } = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name;
  `);
  const counts = {};
  for (const { table_name } of rows) {
    const res = await client.query(`SELECT count(*) FROM "${table_name}"`);
    counts[table_name] = Number(res.rows[0].count);
  }
  return counts;
}

function assertCountsMatch(before, after) {
  const diffs = [];
  for (const table of Object.keys(before)) {
    if (before[table] !== after[table]) {
      diffs.push(`${table}: before=${before[table]}, after=${after[table]} (diff: ${after[table] - before[table]})`);
    }
  }
  if (diffs.length > 0) {
    throw new Error(`Database row counts differed after test run!\n  ${diffs.join("\n  ")}`);
  }
}

async function loginAs(email, password = "Password123!") {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) {
    throw new Error(`Login failed for ${email}: ${res.status} ${await res.text()}`);
  }
  return res.headers.get("set-cookie")?.split(";")[0] || "";
}

async function postOp(cookie, op, body) {
  const res = await fetch(`${BASE_URL}/api/tagging?op=${op}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Cookie: cookie,
    },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, data: json };
}

async function run() {
  console.log("=== Running tagging-flow-check.mjs (Phase 3b & 3c Real HTTP) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let sessionSnapshotOk = false;

  try {
    // 0. Pre-run table counts and tracking IDs
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);
    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);
    sessionSnapshotOk = true;
    console.log(`   [INFO] Pre-test table row counts recorded across ${Object.keys(countsBefore).length} tables`);

    // Ensure taxonomy is frozen
    await ownerClient.query("UPDATE taxonomy_version SET status = 'frozen' WHERE id = 1");

    // Log in distinct roles
    const annotatorCookie = await loginAs("annotator1@mezzala.test");
    const qaLeadCookie = await loginAs("qalead@mezzala.test");
    const analystCookie = await loginAs("analyst@mezzala.test");
    const coachCookie = await loginAs("coach@mezzala.test");
    const adminCookie = await loginAs("admin@mezzala.test");

    console.log("\n-> 1. Setup Flow: team -> match -> lineup -> minors -> sync -> timeline -> direction");

    // 1.1 team.add
    const teamRes = await postOp(qaLeadCookie, "team.add", {
      code: `FLOW_${Date.now()}`,
      name: "FLOW_CHECK_OPP_TEAM",
      name_ar: "فريق الخصم",
      is_tenant_team: false,
    });
    if (teamRes.status !== 200) throw new Error(`team.add failed: ${JSON.stringify(teamRes)}`);
    const oppTeamId = teamRes.data.id;
    console.log(`   [PASS] team.add -> 200 (team_id: ${oppTeamId})`);

    const homeTeamRes = await postOp(qaLeadCookie, "team.add", {
      code: `FLOW_HOME_${Date.now()}`,
      name: "FLOW_CHECK_HOME_TEAM",
      name_ar: "الفريق المضيف",
      is_tenant_team: true,
    });
    if (homeTeamRes.status !== 200) throw new Error(`team.add (home) failed: ${JSON.stringify(homeTeamRes)}`);
    const homeTeamId = homeTeamRes.data.id;

    // match.save with a team id that does not exist -> 404 (not a 500 from the FK)
    const badTeam = await postOp(qaLeadCookie, "match.save", {
      code: `FLOW_BADTEAM_${Date.now()}`, match_date: "2026-12-15", home_team_id: 999999, away_team_id: oppTeamId, force: true,
    });
    if (badTeam.status !== 404) throw new Error(`match.save unknown team expected 404, got ${JSON.stringify(badTeam)}`);
    console.log("   [PASS] match.save with unknown team -> 404 not_found");

    // 1.2 match.save
    const matchCode = `FLOW_CHECK_MATCH_${Date.now()}`;
    const matchRes = await postOp(qaLeadCookie, "match.save", {
      code: matchCode,
      match_date: "2026-12-15",
      competition: "Flow League",
      home_team_id: homeTeamId,
      away_team_id: oppTeamId,
      force: true,
    });
    if (matchRes.status !== 200) throw new Error(`match.save failed: ${JSON.stringify(matchRes)}`);
    const matchId = matchRes.data.id;
    console.log(`   [PASS] match.save -> 200 (match_id: ${matchId})`);

    // 1.3 minors.set
    const minorsOwn = await postOp(qaLeadCookie, "minors.set", { match_id: matchId, side: "own", status: "none" });
    const minorsOpp = await postOp(qaLeadCookie, "minors.set", { match_id: matchId, side: "opp", status: "none" });
    if (minorsOwn.status !== 200 || minorsOpp.status !== 200) throw new Error("minors.set failed");
    console.log("   [PASS] minors.set -> 200 (both sides none)");

    // 1.4 lineup.save
    const lineupOwn = await postOp(qaLeadCookie, "lineup.save", {
      match_id: matchId,
      side: "own",
      expected_version: 0,
      players: [
        { shirt: 1, label: "Keeper", player_key: "K_1", starter: true },
        { shirt: 10, label: "Captain", player_key: "C_10", starter: true },
      ],
    });
    const lineupOpp = await postOp(qaLeadCookie, "lineup.save", {
      match_id: matchId,
      side: "opp",
      expected_version: 0,
      players: [{ shirt: 9, label: "Opp Striker", player_key: "S_9", starter: true }],
    });
    if (lineupOwn.status !== 200 || lineupOpp.status !== 200) throw new Error("lineup.save failed");
    console.log("   [PASS] lineup.save -> 200 (own and opp lineups saved)");

    // Add media asset directly via owner client (rights_record + media_asset)
    let mediaId;
    await ownerClient.query("SET session_replication_role = replica;");
    const rrRes = await ownerClient.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose) VALUES ('GCLUB', $1, 'flow_test', 'analysis') RETURNING id`,
      [matchId]
    );
    const mediaRes = await ownerClient.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms, upload_state, sha256)
       VALUES ('GCLUB', $1, 'original', 'flow_test.mp4', $2, 5400000, 'completed', 'flow_test_sha256') RETURNING id`,
      [matchId, rrRes.rows[0].id]
    );
    mediaId = mediaRes.rows[0].id;
    await ownerClient.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
       VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/flow_test.mp4"}', 'succeeded', '{"sha256":"flow_test_sha256","matches_expected":true}'),
              ('GCLUB', 'probe', $1, '{"key":"GCLUB/flow_test.mp4"}', 'succeeded', '{"duration_ms":5400000}')`,
      [String(mediaId)]
    );
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    // 1.5 sync.save
    const syncRes = await postOp(qaLeadCookie, "sync.save", {
      match_id: matchId,
      expected_version: 0,
      anchors: [
        { period: 1, kind: "kickoff", video_ms: 60000, period_ms: 0 },
        { period: 1, kind: "period_end", video_ms: 2760000, period_ms: 2700000 },
      ],
    });
    if (syncRes.status !== 200) throw new Error(`sync.save failed: ${JSON.stringify(syncRes)}`);
    console.log("   [PASS] sync.save -> 200 (kickoff and period_end anchors saved)");

    // 1.6 timeline.add
    const tlRes = await postOp(qaLeadCookie, "timeline.add", {
      match_id: matchId,
      period: 1,
      period_ms: 0,
      event_code: "period_start",
      data: { description: "Match Kickoff" },
    });
    if (tlRes.status !== 200) throw new Error(`timeline.add failed: ${JSON.stringify(tlRes)}`);
    console.log("   [PASS] timeline.add -> 200 (kickoff milestone recorded)");

    // 1.7 direction.set
    const dirRes = await postOp(qaLeadCookie, "direction.set", {
      match_id: matchId,
      period: 1,
      attack_dir: "left_to_right",
    });
    if (dirRes.status !== 200) throw new Error(`direction.set failed: ${JSON.stringify(dirRes)}`);
    console.log("   [PASS] direction.set -> 200 (period 1 attacking direction set)");

    console.log("\n-> 2. Pass Flow: open -> annotate -> annotate idempotent duplicate -> revise -> withdraw -> coverage -> submit");

    // 2.1 pass.open
    const passRes = await postOp(annotatorCookie, "pass.open", { match_id: matchId, purpose: "primary" });
    if (passRes.status !== 200) throw new Error(`pass.open failed: ${JSON.stringify(passRes)}`);
    const passId = passRes.data.pass.id;
    console.log(`   [PASS] pass.open -> 200 (pass_id: ${passId}, status: open)`);

    // 2.2 annotate
    const clientOpId = `FLOW_OP_ANN_${Date.now()}`;
    const ann1 = await postOp(annotatorCookie, "annotate", {
      pass_id: passId,
      client_op_id: clientOpId,
      term_code: "pass",
      side: "own",
      video_ms: 90000,
      shirt: 1,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "C_10" },
    });
    if (ann1.status !== 200) throw new Error(`annotate failed: ${JSON.stringify(ann1)}`);
    const annotationId = ann1.data.annotation_id;
    console.log(`   [PASS] annotate -> 200 (annotation_id: ${annotationId}, period_ms: ${ann1.data.period_ms})`);

    // 2.3 annotate again with SAME client_op_id -> idempotent 200, exactly 1 row
    const ann2 = await postOp(annotatorCookie, "annotate", {
      pass_id: passId,
      client_op_id: clientOpId,
      term_code: "pass",
      side: "own",
      video_ms: 90000,
      shirt: 1,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "C_10" },
    });
    if (ann2.status !== 200 || !ann2.data.idempotent) {
      throw new Error(`idempotent duplicate annotate failed: ${JSON.stringify(ann2)}`);
    }
    const annRowCount = await ownerClient.query("SELECT COUNT(*) FROM annotation WHERE client_op_id = $1", [clientOpId]);
    if (Number(annRowCount.rows[0].count) !== 1) {
      throw new Error(`Expected exactly 1 row in DB for client_op_id, found ${annRowCount.rows[0].count}`);
    }
    console.log("   [PASS] duplicate annotate with same client_op_id -> 200 (idempotent: true, 1 row in DB)");

    // 2.4 revise
    const revRes = await postOp(annotatorCookie, "revise", {
      annotation_id: annotationId,
      expected_rev: 1,
      reason: "Correcting notes",
      note: "Accurate pass to captain",
    });
    if (revRes.status !== 200 || revRes.data.rev !== 2) throw new Error(`revise failed: ${JSON.stringify(revRes)}`);
    console.log("   [PASS] revise -> 200 (rev: 2)");

    // 2.5 withdraw
    const withdrawRes = await postOp(annotatorCookie, "revise", {
      annotation_id: annotationId,
      expected_rev: 2,
      withdraw: true,
      reason: "Tagged offside action in error",
    });
    if (withdrawRes.status !== 200 || withdrawRes.data.state !== "withdrawn" || withdrawRes.data.rev !== 3) {
      throw new Error(`withdraw failed: ${JSON.stringify(withdrawRes)}`);
    }
    console.log("   [PASS] withdraw -> 200 (rev: 3, state: withdrawn)");

    // 2.6 coverage.declare
    const covRes = await postOp(annotatorCookie, "coverage.declare", {
      pass_id: passId,
      side: "own",
      period: 1,
      term_codes: ["pass", "shot"],
    });
    if (covRes.status !== 200) throw new Error(`coverage.declare failed: ${JSON.stringify(covRes)}`);
    console.log("   [PASS] coverage.declare -> 200");

    // 2.7 pass.submit -> writes in_review when no other open pass remains
    const subRes = await postOp(annotatorCookie, "pass.submit", { pass_id: passId });
    if (subRes.status !== 200 || subRes.data.status !== "submitted") {
      throw new Error(`pass.submit failed: ${JSON.stringify(subRes)}`);
    }
    const statusRes = await ownerClient.query(
      "SELECT status FROM tg_match_status WHERE match_id = $1 ORDER BY id DESC LIMIT 1",
      [matchId]
    );
    if (statusRes.rows[0]?.status !== "in_review") {
      throw new Error(`Expected match status 'in_review', got '${statusRes.rows[0]?.status}'`);
    }
    console.log("   [PASS] pass.submit -> 200 (pass status: submitted, match status: in_review)");

    console.log("\n-> 3. Verifying all 9 pass.open Precondition Refusals (Pack §2.3 wording)");

    // 3.1 role refusal: coach -> 403
    const precRole = await postOp(coachCookie, "pass.open", { match_id: matchId, purpose: "primary" });
    if (precRole.status !== 403) throw new Error(`precRole expected 403, got ${precRole.status}`);
    console.log("   [PASS] precondition: role -> 403 forbidden");

    // Create match for testing remaining preconditions
    const precMatchCode = `FLOW_PREC_MATCH_${Date.now()}`;
    const pmm = await postOp(qaLeadCookie, "match.save", {
      code: precMatchCode,
      match_date: "2026-12-16",
      competition: "Prec Cup",
      home_team_id: homeTeamId,
      away_team_id: oppTeamId,
      force: true,
    });
    const precMatchId = pmm.data.id;

    // 3.2 match_signed refusal
    await ownerClient.query("SET session_replication_role = replica;");
    await ownerClient.query(
      `INSERT INTO match_signoff (club_id, match_id, action, signed_by)
       VALUES ('GCLUB', $1, 'sign', 1)`,
      [precMatchId]
    );
    await ownerClient.query("SET session_replication_role = DEFAULT;");
    const precSigned = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precSigned.status !== 400 || precSigned.data.error !== "match_signed") {
      throw new Error(`precSigned expected 400 match_signed, got ${JSON.stringify(precSigned)}`);
    }
    console.log("   [PASS] precondition: match_signed -> 400 match_signed");

    // Remove signoff to test next precondition
    await ownerClient.query("SET session_replication_role = replica;");
    await ownerClient.query("DELETE FROM match_signoff WHERE match_id = $1", [precMatchId]);
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    // 3.3 taxonomy_not_frozen refusal (target version id=1 only)
    await ownerClient.query("UPDATE taxonomy_version SET status = 'draft' WHERE id = 1");
    const precTax = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    await ownerClient.query("UPDATE taxonomy_version SET status = 'frozen' WHERE id = 1");
    if (precTax.status !== 400 || precTax.data.error !== "taxonomy_not_frozen") {
      throw new Error(`precTax expected 400 taxonomy_not_frozen, got ${JSON.stringify(precTax)}`);
    }
    console.log("   [PASS] precondition: taxonomy_not_frozen -> 400 taxonomy_not_frozen");

    // 3.4 minors_undeclared refusal
    const precMinors = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precMinors.status !== 400 || precMinors.data.error !== "minors_undeclared") {
      throw new Error(`precMinors expected 400 minors_undeclared, got ${JSON.stringify(precMinors)}`);
    }
    console.log("   [PASS] precondition: minors_undeclared -> 400 minors_undeclared");

    // Declare minors to test lineup_missing
    await postOp(qaLeadCookie, "minors.set", { match_id: precMatchId, side: "own", status: "none" });
    await postOp(qaLeadCookie, "minors.set", { match_id: precMatchId, side: "opp", status: "none" });

    // 3.5 lineup_missing refusal
    const precLineup = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precLineup.status !== 400 || precLineup.data.error !== "lineup_missing") {
      throw new Error(`precLineup expected 400 lineup_missing, got ${JSON.stringify(precLineup)}`);
    }
    console.log("   [PASS] precondition: lineup_missing -> 400 lineup_missing");

    // Save lineups to test media_missing
    await postOp(qaLeadCookie, "lineup.save", {
      match_id: precMatchId,
      side: "own",
      expected_version: 0,
      players: [{ shirt: 1, label: "GK", player_key: "K_1", starter: true }],
    });
    await postOp(qaLeadCookie, "lineup.save", {
      match_id: precMatchId,
      side: "opp",
      expected_version: 0,
      players: [{ shirt: 9, label: "FW", player_key: "FW_9", starter: true }],
    });

    // 3.6 media_missing refusal
    const precMedia = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precMedia.status !== 400 || precMedia.data.error !== "media_missing") {
      throw new Error(`precMedia expected 400 media_missing, got ${JSON.stringify(precMedia)}`);
    }
    console.log("   [PASS] precondition: media_missing -> 400 media_missing");

    // Add media to test kickoff_unsynced
    await ownerClient.query("SET session_replication_role = replica;");
    const rrPrec = await ownerClient.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose) VALUES ('GCLUB', $1, 'flow_test', 'analysis') RETURNING id`,
      [precMatchId]
    );
    const precMediaRes = await ownerClient.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, rights_record_id, duration_ms, upload_state, sha256)
       VALUES ('GCLUB', $1, 'original', 'prec_test.mp4', $2, 5400000, 'completed', 'prec_test_sha256') RETURNING id`,
      [precMatchId, rrPrec.rows[0].id]
    );
    await ownerClient.query(
      `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
       VALUES ('GCLUB', 'hash', $1, '{"key":"GCLUB/prec_test.mp4"}', 'succeeded', '{"sha256":"prec_test_sha256","matches_expected":true}'),
              ('GCLUB', 'probe', $1, '{"key":"GCLUB/prec_test.mp4"}', 'succeeded', '{"duration_ms":5400000}')`,
      [String(precMediaRes.rows[0].id)]
    );
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    // 3.7 kickoff_unsynced refusal
    const precKickoff = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precKickoff.status !== 400 || precKickoff.data.error !== "kickoff_unsynced") {
      throw new Error(`precKickoff expected 400 kickoff_unsynced, got ${JSON.stringify(precKickoff)}`);
    }
    console.log("   [PASS] precondition: kickoff_unsynced -> 400 kickoff_unsynced");

    // Save sync anchors
    await postOp(qaLeadCookie, "sync.save", {
      match_id: precMatchId,
      expected_version: 0,
      anchors: [{ period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 }],
    });

    // Open first pass for qa_lead (primary)
    const pOpen1 = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (pOpen1.status !== 200) throw new Error(`pOpen1 failed: ${JSON.stringify(pOpen1)}`);

    // 3.8 user_has_open_pass refusal: qa_lead tries to open a second primary pass
    const precUserOpen = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "primary" });
    if (precUserOpen.status !== 400 || precUserOpen.data.error !== "user_has_open_pass") {
      throw new Error(`precUserOpen expected 400 user_has_open_pass, got ${JSON.stringify(precUserOpen)}`);
    }
    console.log("   [PASS] precondition: user_has_open_pass -> 400 user_has_open_pass");

    // 3.9 cannot_hold_primary_and_blind refusal: mark primary pass as submitted so user has no open pass
    await ownerClient.query("UPDATE tagging_pass SET status = 'submitted' WHERE id = $1", [pOpen1.data.pass.id]);
    const precBlind = await postOp(qaLeadCookie, "pass.open", { match_id: precMatchId, purpose: "blind_second" });
    if (precBlind.status !== 400 || precBlind.data.error !== "cannot_hold_primary_and_blind") {
      throw new Error(`precBlind expected 400 cannot_hold_primary_and_blind, got ${JSON.stringify(precBlind)}`);
    }
    console.log("   [PASS] precondition: cannot_hold_primary_and_blind -> 400 cannot_hold_primary_and_blind");

    console.log("\n-> 4. Verifying Role Refusals for all 20 POST operations");

    // POST operations test matrix: operation and a refused role
    const POST_ROLE_TESTS = [
      { op: "match.save", cookie: annotatorCookie, body: { code: "X" } },
      { op: "team.add", cookie: annotatorCookie, body: { name: "X" } },
      { op: "lineup.save", cookie: coachCookie, body: { match_id: matchId } },
      { op: "minors.set", cookie: annotatorCookie, body: { match_id: matchId } },
      { op: "timeline.add", cookie: coachCookie, body: { match_id: matchId } },
      { op: "timeline.withdraw", cookie: coachCookie, body: { timeline_id: 1 } },
      { op: "direction.set", cookie: coachCookie, body: { match_id: matchId } },
      { op: "sync.save", cookie: annotatorCookie, body: { match_id: matchId } },
      { op: "pass.open", cookie: coachCookie, body: { match_id: matchId } },
      { op: "annotate", cookie: coachCookie, body: { pass_id: 1 } },
      { op: "revise", cookie: coachCookie, body: { annotation_id: 1 } },
      { op: "coverage.declare", cookie: coachCookie, body: { pass_id: 1 } },
      { op: "pass.submit", cookie: coachCookie, body: { pass_id: 1 } },
      { op: "pass.abandon", cookie: coachCookie, body: { pass_id: 1 } },
      { op: "template.save", cookie: analystCookie, body: { name: "T" } },
      { op: "taxonomy.freeze", cookie: analystCookie, body: {} },
      { op: "invite", cookie: annotatorCookie, body: { email: "a@b.com" } },
      { op: "assign", cookie: analystCookie, body: { match_id: matchId } },
      { op: "unassign", cookie: analystCookie, body: { match_id: matchId } },
      { op: "profile.note", cookie: analystCookie, body: { user_id: 1 } },
    ];

    for (const test of POST_ROLE_TESTS) {
      const res = await postOp(test.cookie, test.op, test.body);
      if (res.status !== 403) {
        throw new Error(`Expected 403 Forbidden for POST op=${test.op}, got ${res.status}`);
      }
      if (!res.data.error || !res.data.error_ar) {
        throw new Error(`Expected bilingual error payload for op=${test.op}, got: ${JSON.stringify(res.data)}`);
      }
    }
    console.log(`   [PASS] All ${POST_ROLE_TESTS.length} POST ops strictly enforce 403 Forbidden for unauthorized roles`);

    console.log("\n-> 4b. Verifying Admin Ops Evidence (template.save, taxonomy.freeze, invite, assign, unassign, profile.note)");

    // 4b.1 template.save: 400 invalid_term_code
    const tBadTerm = await postOp(qaLeadCookie, "template.save", {
      name: "FLOW_TEMPLATE_BAD",
      expected_rev: 0,
      layout_json: { term: "nonexistent_term_xyz" },
    });
    if (tBadTerm.status !== 400 || tBadTerm.data.error !== "invalid_term_code") {
      throw new Error(`template.save invalid_term_code expected 400, got ${JSON.stringify(tBadTerm)}`);
    }
    console.log("   [PASS] template.save: invalid term code -> 400 invalid_term_code");

    // 4b.2 template.save: 409 conflict on stale expected_rev
    const tConflict = await postOp(qaLeadCookie, "template.save", {
      name: "FLOW_TEMPLATE_CONF",
      expected_rev: 99,
      layout_json: { term: "pass" },
    });
    if (tConflict.status !== 409 || tConflict.data.error !== "conflict") {
      throw new Error(`template.save 409 expected, got ${JSON.stringify(tConflict)}`);
    }
    console.log("   [PASS] template.save: stale expected_rev -> 409 conflict");

    // 4b.3 template.save: happy path
    const tValid = await postOp(qaLeadCookie, "template.save", {
      name: "FLOW_TEMPLATE_VALID",
      expected_rev: 0,
      layout_json: { term: "pass" },
    });
    if (tValid.status !== 200 || !tValid.data.version_id) {
      throw new Error(`template.save happy path failed: ${JSON.stringify(tValid)}`);
    }
    console.log(`   [PASS] template.save: happy path saved template_id=${tValid.data.tag_template_id} rev=${tValid.data.version}`);

    // 4b.4 taxonomy.freeze: 400 already_frozen (since taxonomy is already frozen)
    const tfFrozen = await postOp(qaLeadCookie, "taxonomy.freeze", {});
    if (tfFrozen.status !== 400 || tfFrozen.data.error !== "already_frozen") {
      throw new Error(`taxonomy.freeze expected 400 already_frozen, got ${JSON.stringify(tfFrozen)}`);
    }
    console.log("   [PASS] taxonomy.freeze: already frozen -> 400 already_frozen");

    // 4b.5 invite: happy path, raw token returned once, assert raw token is NOT in DB column or logs
    const inviteRes = await postOp(adminCookie, "invite", {
      email: "flow_admin_invite@mezzala.test",
      role: "annotator",
    });
    if (inviteRes.status !== 200 || !inviteRes.data.token) {
      throw new Error(`invite happy path failed: ${JSON.stringify(inviteRes)}`);
    }
    const rawInviteToken = inviteRes.data.token;
    const inviteDb = await ownerClient.query("SELECT * FROM tg_invite WHERE id = $1", [inviteRes.data.id]);
    if (inviteDb.rows.length === 0) throw new Error("Invite row not found in db");
    const invRow = inviteDb.rows[0];
    if (invRow.token_hash === rawInviteToken) {
      throw new Error("FAIL: Raw token stored directly in database instead of SHA-256 hash!");
    }
    for (const [k, v] of Object.entries(invRow)) {
      if (String(v).includes(rawInviteToken)) {
        throw new Error(`FAIL: Raw invite token found in column ${k}!`);
      }
    }
    console.log("   [PASS] invite: token returned once to client, ONLY sha256 stored in DB, no raw token in any column");

    // 4b.6 assign & unassign
    const assignRes = await postOp(qaLeadCookie, "assign", {
      match_id: matchId,
      user_id: 3,
      role: "annotator",
      workload_hours: 3.5,
    });
    if (assignRes.status !== 200 || !assignRes.data.id) {
      throw new Error(`assign happy path failed: ${JSON.stringify(assignRes)}`);
    }
    console.log(`   [PASS] assign: assigned user 3 to match ${matchId} (workload: 3.5h)`);

    const unassignRes = await postOp(qaLeadCookie, "unassign", {
      assignment_id: assignRes.data.id,
    });
    if (unassignRes.status !== 200 || !unassignRes.data.unassigned) {
      throw new Error(`unassign happy path failed: ${JSON.stringify(unassignRes)}`);
    }
    console.log(`   [PASS] unassign: successfully unassigned assignment ${assignRes.data.id}`);

    // 4b.7 profile.note
    const noteRes = await postOp(qaLeadCookie, "profile.note", {
      user_id: 3,
      note: "Tagging flow check verified note",
    });
    if (noteRes.status !== 200 || noteRes.data.notes !== "Tagging flow check verified note") {
      throw new Error(`profile.note happy path failed: ${JSON.stringify(noteRes)}`);
    }
    console.log("   [PASS] profile.note: note recorded on tagger profile");

    console.log("\nALL Phase 3b and 3c tagging flows verified successfully!");
  } finally {
    console.log("\n-> Cleaning up fixtures and asserting database row count invariance...");
    try {
      await ownerClient.query("SET session_replication_role = replica;");

      // Delete annotations, revisions, passes, etc. for test fixtures
      await ownerClient.query(`
        DELETE FROM annotation_revision WHERE annotation_id IN (
          SELECT id FROM annotation WHERE client_op_id LIKE 'FLOW_OP_%'
        )
      `);
      await ownerClient.query("DELETE FROM annotation WHERE client_op_id LIKE 'FLOW_OP_%'");
      await ownerClient.query(`
        DELETE FROM tg_coverage WHERE pass_id IN (
          SELECT id FROM tagging_pass WHERE match_id IN (
            SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
          )
        )
      `);
      await ownerClient.query(`
        DELETE FROM tagging_pass WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_direction WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_timeline WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM sync_anchor WHERE sync_set_id IN (
          SELECT id FROM sync_set WHERE match_id IN (
            SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
          )
        )
      `);
      await ownerClient.query(`
        DELETE FROM sync_set WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM media_job WHERE asset_ref IN (
          SELECT id::text FROM media_asset WHERE match_id IN (
            SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
          )
        )
      `);
      await ownerClient.query(`
        DELETE FROM media_asset WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM rights_record WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_lineup WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_minors WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_match_status WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM match_signoff WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'FLOW_%'
        )
      `);
      await ownerClient.query("DELETE FROM tg_assignment WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'FLOW_%')");
      await ownerClient.query("DELETE FROM tg_match WHERE code LIKE 'FLOW_%'");
      await ownerClient.query("DELETE FROM tg_team WHERE name LIKE 'FLOW_%'");
      await ownerClient.query("DELETE FROM tag_template_version WHERE tag_template_id IN (SELECT id FROM tag_template WHERE name LIKE 'FLOW_%')");
      await ownerClient.query("DELETE FROM tag_template WHERE name LIKE 'FLOW_%'");
      await ownerClient.query("DELETE FROM tg_invite WHERE email LIKE 'flow_%'");
      await ownerClient.query("DELETE FROM tagger_profile WHERE user_id = 3");

      if (maxAuditId !== undefined) {
        await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
      }
      if (sessionSnapshotOk) {
        if (initialTokens.length > 0) {
          await ownerClient.query("DELETE FROM sessions WHERE token_hash != ALL($1::text[])", [initialTokens]);
        } else {
          await ownerClient.query("DELETE FROM sessions");
        }
      }

      await ownerClient.query("UPDATE taxonomy_version SET status = 'frozen' WHERE id = 1");
      await ownerClient.query("SET session_replication_role = DEFAULT;");
    } catch (cleanupErr) {
      console.error("Fixture cleanup error:", cleanupErr.message);
    }

    const countsAfter = await getTableCounts(ownerClient);
    ownerClient.release();

    if (countsBefore) {
      assertCountsMatch(countsBefore, countsAfter);
      console.log(`   [PASS] Table row counts before and after are identical across all ${Object.keys(countsBefore).length} tables`);
    }
    await ownerPool.end();
  }
}

run().catch(async (err) => {
  console.error("FAIL:", err.message);
  await ownerPool.end().catch(() => {});
  process.exit(1);
});
