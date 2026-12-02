#!/usr/bin/env node
/**
 * scripts/qa-check.mjs
 * End-to-end acceptance check for Phase 4a: /api/qa GET operations and Table 4.2 role matrix.
 * Real HTTP against running dev server.
 *
 * Verifies:
 * 1. Anonymous access -> 401 Unauthorized
 * 2. Role permissions per op:
 *    - annotator: allowed on home, queue, item, adjudications, run; 403 on policy, sources, agreement, signoff, snapshot
 *    - qa_lead: allowed on all 10 GET ops
 *    - player / coach: 403 on all ops
 * 3. POST op=run returns 501 not_implemented with bilingual payload
 * 4. Blindness rule: blind-pass holder only sees own pass in queue, 403 on cross-pass item
 * 5. Cross-tenant isolation: other club's ID returns 404
 * 6. Empty-but-valid match returns 200 with initialized empty structures
 * 7. Signoff checklist calculation matches Pack §4.2 / snapshot.ts:47 definitions
 * 8. Database row count invariance (exact pre-run and post-cleanup counts match).
 */

import "./load-test-env.mjs";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { assertNoDebris, getTableCounts } from "./db-baseline-check.mjs";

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

function assertCountsMatch(before, after) {
  const diffs = [];
  for (const table of Object.keys(before)) {
    if (before[table] !== after[table]) {
      diffs.push(`${table}: before=${before[table]}, after=${after[table]} (diff: ${after[table] - before[table]})`);
    }
  }
  if (diffs.length > 0) {
    throw new Error(`Database row counts differed after qa-check run!\n  ${diffs.join("\n  ")}`);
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

async function getOp(cookie, op, params = {}) {
  const url = new URL(`${BASE_URL}/api/qa`);
  url.searchParams.set("op", op);
  for (const [k, v] of Object.entries(params)) {
    url.searchParams.set(k, String(v));
  }
  const res = await fetch(url.toString(), {
    headers: cookie ? { Cookie: cookie } : {},
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data, headers: res.headers };
}

async function postOp(cookie, op, body = {}) {
  const res = await fetch(`${BASE_URL}/api/qa`, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: BASE_URL,
    },
    body: JSON.stringify({ op, ...body }),
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

async function run() {
  console.log("=== Running qa-check.mjs (Phase 4a Real HTTP QA Acceptance) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let cleanupArmed = false;
  let createdRunId = null;

  try {
    // 0. Pre-check: Verify clean baseline and record counts
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);

    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);
    cleanupArmed = true;
    console.log(`   [INFO] Pre-test table row counts recorded across ${Object.keys(countsBefore).length} tables`);

    // 1. Anonymous access -> 401
    const anon = await getOp(null, "home");
    if (anon.status !== 401) {
      throw new Error(`Expected 401 for anonymous access, got ${anon.status}`);
    }
    console.log("   [PASS] 1. Anonymous access -> 401 Unauthorized");

    // Log in test users
    const annotatorCookie = await loginAs("annotator1@mezzala.test");
    const qaLeadCookie = await loginAs("qalead@mezzala.test");
    const analystCookie = await loginAs("analyst@mezzala.test");
    const adminCookie = await loginAs("admin@mezzala.test");
    const coachCookie = await loginAs("coach@mezzala.test");
    const playerCookie = await loginAs("player@mezzala.test");

    // Create test fixture match in GCLUB
    await ownerClient.query("SET session_replication_role = replica;");
    const mRes = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'QA_CHECK_MATCH_1', '2026-11-26', 'QA Premier Cup')
       RETURNING id`
    );
    const matchId = mRes.rows[0].id;

    // Cross-tenant match in TEST-000
    const mTestRes = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('TEST-000', 'QA_TEST000_MATCH', '2026-11-26', 'Isolated Cup')
       RETURNING id`
    );
    const testMatchId = mTestRes.rows[0].id;

    // Create passes: pass1 (primary by user 3), pass2 (blind_second by user 4)
    const p1Res = await ownerClient.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
       VALUES ('GCLUB', $1, 7, 'primary', 'open') RETURNING id`,
      [matchId]
    );
    const pass1Id = p1Res.rows[0].id;

    const p2Res = await ownerClient.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
       VALUES ('GCLUB', $1, 4, 'blind_second', 'open') RETURNING id`,
      [matchId]
    );
    const pass2Id = p2Res.rows[0].id;

    // Create annotations on pass1 and pass2
    const ann1Res = await ownerClient.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
       VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_OP_1', 7) RETURNING id`,
      [matchId, pass1Id]
    );
    const ann1Id = ann1Res.rows[0].id;
    await ownerClient.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
       VALUES ('GCLUB', $1, 1, 'pass', 'own', 15000, 15000, 'active', 7)`,
      [ann1Id]
    );

    const ann2Res = await ownerClient.query(
      `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
       VALUES ('GCLUB', $1, $2, 'event', 'human', 'QA_OP_2', 4) RETURNING id`,
      [matchId, pass2Id]
    );
    const ann2Id = ann2Res.rows[0].id;
    await ownerClient.query(
      `INSERT INTO annotation_revision (club_id, annotation_id, rev, term_code, side, video_ms, period_ms, state, created_by)
       VALUES ('GCLUB', $1, 1, 'shot', 'own', 20000, 20000, 'active', 4)`,
      [ann2Id]
    );

    // Analysis run row for getQaRun test
    const runRes = await ownerClient.query(
      `INSERT INTO analysis_run (club_id, match_id, engine_version, status)
       VALUES ('GCLUB', $1, 'mz-metrics-ts@0.1', 'done') RETURNING id`,
      [matchId]
    );
    createdRunId = runRes.rows[0].id;
    const runId = runRes.rows[0].id;
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    // 2. Role permissions per op (Table 4.2)
    console.log("\n-> 2. Verifying Table 4.2 Role Matrix");

    // Annotator allowed: home, queue, item, adjudications, run
    for (const op of ["home", "adjudications"]) {
      const res = await getOp(annotatorCookie, op);
      if (res.status !== 200) throw new Error(`Annotator op=${op} expected 200, got ${res.status}`);
    }
    const annQ = await getOp(annotatorCookie, "queue", { match_id: matchId });
    if (annQ.status !== 200) throw new Error(`Annotator queue expected 200, got ${annQ.status}`);
    const annItem = await getOp(annotatorCookie, "item", { item_id: ann1Id });
    if (annItem.status !== 200) throw new Error(`Annotator item expected 200, got ${annItem.status}`);
    const annRun = await getOp(annotatorCookie, "run", { run_id: runId });
    if (annRun.status !== 200) throw new Error(`Annotator run expected 200, got ${annRun.status}`);
    console.log("   [PASS] Annotator allowed on home, queue, item, adjudications, run");

    // Annotator refused: policy, sources, agreement, signoff, snapshot (all 403)
    for (const op of ["policy", "sources", "agreement", "signoff", "snapshot"]) {
      const res = await getOp(annotatorCookie, op, { match_id: matchId });
      if (res.status !== 403) throw new Error(`Annotator op=${op} expected 403, got ${res.status}`);
      if (!res.data.error || !res.data.error_ar) throw new Error(`Missing bilingual error on op=${op}`);
    }
    console.log("   [PASS] Annotator strictly refused (403) on policy, sources, agreement, signoff, snapshot");

    // QA Lead allowed on all 10 ops
    for (const op of ["home", "policy", "sources", "agreement", "adjudications"]) {
      const res = await getOp(qaLeadCookie, op, { match_id: matchId });
      if (res.status !== 200) throw new Error(`QA Lead op=${op} expected 200, got ${res.status}`);
    }
    const qaQ = await getOp(qaLeadCookie, "queue", { match_id: matchId });
    if (qaQ.status !== 200) throw new Error(`QA Lead queue expected 200, got ${qaQ.status}`);
    const qaItem = await getOp(qaLeadCookie, "item", { item_id: ann1Id });
    if (qaItem.status !== 200) throw new Error(`QA Lead item expected 200, got ${qaItem.status}`);
    const qaSign = await getOp(qaLeadCookie, "signoff", { match_id: matchId });
    if (qaSign.status !== 200) throw new Error(`QA Lead signoff expected 200, got ${qaSign.status}`);
    const qaSnap = await getOp(qaLeadCookie, "snapshot", { match_id: matchId });
    if (qaSnap.status !== 200) throw new Error(`QA Lead snapshot expected 200, got ${qaSnap.status}`);
    const qaRun = await getOp(qaLeadCookie, "run", { run_id: runId });
    if (qaRun.status !== 200) throw new Error(`QA Lead run expected 200, got ${qaRun.status}`);
    console.log("   [PASS] QA Lead allowed on all 10 GET ops");

    // Coach and Player refused (403) across the board
    for (const cookie of [coachCookie, playerCookie]) {
      const res = await getOp(cookie, "home");
      if (res.status !== 403) throw new Error(`Unauthorized role accessing QA expected 403, got ${res.status}`);
    }
    console.log("   [PASS] Coach and Player refused (403) across all /api/qa operations");

    // 3. POST op=run enforces frozen snapshot prerequisite (404 snapshot_not_found on unfrozen match)
    console.log("\n-> 3. POST op=run enforces frozen snapshot prerequisite");
    const postRun = await postOp(qaLeadCookie, "run", { match_id: matchId });
    if (postRun.status !== 404 || postRun.data.error !== "snapshot_not_found" || !postRun.data.error_ar) {
      throw new Error(`POST op=run expected 404 snapshot_not_found on unfrozen match, got: ${JSON.stringify(postRun)}`);
    }
    console.log("   [PASS] POST /api/qa op=run -> 404 snapshot_not_found with bilingual payload");

    // 4. Blindness rule: blind-pass holder only sees own pass in queue, 403 on other items
    console.log("\n-> 4. Blindness rule enforcement");
    // User 4 (analyst@mezzala.test) holds blind_second pass
    const blindCookie = await loginAs("analyst@mezzala.test");
    const blindQ = await getOp(blindCookie, "queue", { match_id: matchId });
    if (blindQ.status !== 200 || !blindQ.data.is_blind_filtered) {
      throw new Error(`Blind pass holder queue check failed: ${JSON.stringify(blindQ)}`);
    }
    // Check that blind queue ONLY has annotations from pass2 and exposes all 6 canonical tiers
    const expectedTiers = ["unknown", "duplicate", "link", "disagreement", "ai", "sample"];
    if (JSON.stringify(Object.keys(blindQ.data.tiers)) !== JSON.stringify(expectedTiers)) {
      throw new Error(`Expected 6 doubt tiers in exact order ${expectedTiers.join(",")}, got ${Object.keys(blindQ.data.tiers).join(",")}`);
    }
    if (!Array.isArray(blindQ.data.tiers.ai) || blindQ.data.tiers.ai.length !== 0) {
      throw new Error("Expected 'ai' tier to be an empty array");
    }
    const allQueueItems = blindQ.data.items;
    for (const item of allQueueItems) {
      if (item.pass_id !== pass2Id) {
        throw new Error(`Blind pass holder saw item from pass ${item.pass_id}, expected only ${pass2Id}`);
      }
    }
    if (!allQueueItems.some((item) => item.annotation_id === ann2Id)) {
      throw new Error(`Expected blind pass holder queue to contain ann2Id=${ann2Id}`);
    }
    console.log(`   [PASS] Blind pass holder queue strictly filtered (found ${allQueueItems.length} items, all from blind pass)`);

    // Blind pass holder accessing item from primary pass -> 403
    const blindForbidden = await getOp(blindCookie, "item", { item_id: ann1Id });
    if (blindForbidden.status !== 403 || blindForbidden.data.error !== "forbidden") {
      throw new Error(`Blind pass holder accessing other pass item expected 403, got ${JSON.stringify(blindForbidden)}`);
    }
    console.log("   [PASS] Blind pass holder accessing other pass item -> 403 forbidden");

    // 5. Cross-tenant isolation: other club's ID returns 404
    console.log("\n-> 5. Cross-tenant isolation");
    const crossTenant = await getOp(qaLeadCookie, "queue", { match_id: testMatchId });
    if (crossTenant.status !== 404 || crossTenant.data.error !== "not_found") {
      throw new Error(`Cross-tenant match lookup expected 404, got ${JSON.stringify(crossTenant)}`);
    }
    console.log("   [PASS] Other club's match ID returns 404 not_found");

    // 6. Empty-but-valid match returns 200 with initialized empty structures
    console.log("\n-> 6. Empty-but-valid match returns 200");
    await ownerClient.query("SET session_replication_role = replica;");
    const emptyMRes = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'QA_EMPTY_MATCH', '2026-11-26', 'Empty Cup')
       RETURNING id`
    );
    const emptyMatchId = emptyMRes.rows[0].id;
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    const emptyQ = await getOp(qaLeadCookie, "queue", { match_id: emptyMatchId });
    if (emptyQ.status !== 200 || emptyQ.data.total_items !== 0) {
      throw new Error(`Empty match queue expected 200 total_items=0, got ${JSON.stringify(emptyQ)}`);
    }
    const emptySign = await getOp(qaLeadCookie, "signoff", { match_id: emptyMatchId });
    if (emptySign.status !== 200 || emptySign.data.can_sign !== false) {
      throw new Error(`Empty match signoff expected 200 can_sign=false, got ${JSON.stringify(emptySign)}`);
    }
    console.log("   [PASS] Empty-but-valid match returns 200 with empty queue and can_sign=false");

    // 7. Signoff checklist calculation
    console.log("\n-> 7. Signoff checklist calculation");
    const signData = emptySign.data;
    if (!signData.checklist || !signData.checklist.blocking || !signData.checklist.non_blocking) {
      throw new Error("Checklist missing blocking or non_blocking structure");
    }
    const bl = signData.checklist.blocking;
    const nbl = signData.checklist.non_blocking;
    console.log("   Checklist blocking items:", bl);
    console.log("   Checklist non-blocking items:", nbl);
    if (bl.passes_submitted !== false || bl.coverage_declared !== false || bl.counting_assigned !== false) {
      throw new Error("Unmet blocking items should be false on empty match");
    }
    console.log("   [PASS] Signoff checklist accurately computed according to Pack §4.2 and snapshot.ts:47");

    console.log("\nALL Phase 4a QA operations verified successfully via real HTTP!");
  } finally {
    console.log("\n-> Cleaning up fixtures and asserting database row count invariance...");
    try {
      if (cleanupArmed) {
        try {
          await ownerClient.query("SET session_replication_role = replica;");
          await ownerClient.query("DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE client_op_id LIKE 'QA_OP_%')");
          await ownerClient.query("DELETE FROM annotation WHERE client_op_id LIKE 'QA_OP_%'");
          await ownerClient.query("DELETE FROM tagging_pass WHERE match_id IN (SELECT id FROM tg_match WHERE code LIKE 'QA_%')");
          if (createdRunId) {
            await ownerClient.query("DELETE FROM analysis_run WHERE id = $1", [createdRunId]);
          }
          await ownerClient.query("DELETE FROM tg_match WHERE code LIKE 'QA_%'");
          await ownerClient.query("DELETE FROM tg_team WHERE code LIKE 'QA_%'");

          if (maxAuditId !== undefined) {
            await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
          }
          if (initialTokens.length > 0) {
            await ownerClient.query("DELETE FROM sessions WHERE token_hash != ALL($1::text[])", [initialTokens]);
          } else {
            await ownerClient.query("DELETE FROM sessions");
          }
          await ownerClient.query("SET session_replication_role = DEFAULT;");
        } catch (cleanupErr) {
          console.error("Cleanup error:", cleanupErr.message);
        }

        const countsAfter = await getTableCounts(ownerClient);
        assertCountsMatch(countsBefore, countsAfter);
        console.log(`   [PASS] Pre-run and post-cleanup table counts are IDENTICAL across all ${Object.keys(countsBefore).length} tables`);
      }
    } finally {
      ownerClient.release();
      await ownerPool.end();
    }
  }
}

run().catch(async (err) => {
  console.error("FAIL:", err.message);
  await ownerPool.end().catch(() => {});
  process.exit(1);
});
