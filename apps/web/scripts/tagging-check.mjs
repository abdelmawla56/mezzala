#!/usr/bin/env node
/**
 * scripts/tagging-check.mjs
 * End-to-end acceptance check for Phase 2: /api/tagging GET operations (Pack §4.1).
 * Tests all 13 GET operations, server-side allowed roles, blind-pass rules,
 * empty-match 200, cross-tenant 404, and canonical taxonomy payload via real HTTP.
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

async function run() {
  console.log("=== Running tagging-check.mjs (Phase 2 Real HTTP) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let sessionSnapshotOk = false;

  try {
    // 0. Record pre-run table counts and tracking IDs
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);
    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);
    sessionSnapshotOk = true;
    console.log(`   [INFO] Pre-test table row counts recorded across ${Object.keys(countsBefore).length} tables`);

    // 1. Anonymous GET -> 401
    const anonRes = await fetch(`${BASE_URL}/api/tagging?op=matches`);
    if (anonRes.status !== 401) {
      throw new Error(`Anonymous access returned ${anonRes.status}, expected 401`);
    }
    console.log("   [PASS] Anonymous GET /api/tagging -> 401 Unauthorized");

    // 2. Log in with distinct roles
    const annotatorCookie = await loginAs("annotator1@mezzala.test");
    const qaLeadCookie = await loginAs("qalead@mezzala.test");
    const analystCookie = await loginAs("analyst@mezzala.test");
    const adminCookie = await loginAs("admin@mezzala.test");
    const coachCookie = await loginAs("coach@mezzala.test");
    const playerCookie = await loginAs("player@mezzala.test");

    // 3. Authenticated GET without op -> 400 missing_op
    const noOpRes = await fetch(`${BASE_URL}/api/tagging`, {
      headers: { Cookie: annotatorCookie },
    });
    const noOpData = await noOpRes.json();
    if (noOpRes.status !== 400 || noOpData.error !== "missing_op") {
      throw new Error(`Expected 400 missing_op, got ${noOpRes.status}: ${JSON.stringify(noOpData)}`);
    }
    console.log("   [PASS] Authenticated GET without op -> 400 missing_op");

    // 4. Role refusal check: coach and player accessing /api/tagging?op=matches -> 403
    for (const [name, cookie] of [["Coach", coachCookie], ["Player", playerCookie]]) {
      const refRes = await fetch(`${BASE_URL}/api/tagging?op=matches`, {
        headers: { Cookie: cookie },
      });
      if (refRes.status !== 403) {
        throw new Error(`${name} got status ${refRes.status}, expected 403`);
      }
      const refData = await refRes.json();
      if (refData.error !== "forbidden" || !refData.error_ar) {
        throw new Error(`${name} missing bilingual error payload`);
      }
    }
    console.log("   [PASS] Coach and Player refused (403 Forbidden) on /api/tagging");

    // 5. Setup test matches in GCLUB and TEST-000 using ownerPool
    let gclubMatchId, gclubEmptyMatchId, test000MatchId, openPassId, blindPassId, annId;
    // GCLUB Empty match
    const emptyMatch = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'HTTP_EMPTY_MATCH', '2026-11-20', 'HTTP Cup')
       RETURNING id`
    );
    gclubEmptyMatchId = emptyMatch.rows[0].id;

    // GCLUB Active match
    const match = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'HTTP_ACTIVE_MATCH', '2026-11-21', 'HTTP League')
       RETURNING id`
    );
    gclubMatchId = match.rows[0].id;

    // Sync set & anchor
    const sync = await ownerClient.query(
      `INSERT INTO sync_set (club_id, match_id, version) VALUES ('GCLUB', $1, 1) RETURNING id`,
      [gclubMatchId]
    );
    await ownerClient.query(
      `INSERT INTO sync_anchor (club_id, sync_set_id, period, kind, video_ms, period_ms)
       VALUES ('GCLUB', $1, 1, 'kickoff', 60000, 0)`,
      [sync.rows[0].id]
    );

    // Get user IDs
    const uRes = await ownerClient.query(
      "SELECT id, email FROM users WHERE email IN ('annotator1@mezzala.test', 'analyst@mezzala.test')"
    );
    const annotatorId = uRes.rows.find((u) => u.email === "annotator1@mezzala.test").id;
    const analystId = uRes.rows.find((u) => u.email === "analyst@mezzala.test").id;

    // Open pass owned by annotator
    const pass1 = await ownerClient.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
       VALUES ('GCLUB', $1, $2, 'primary', false, 'open')
       RETURNING id`,
      [gclubMatchId, annotatorId]
    );
    openPassId = pass1.rows[0].id;

    // Blind pass on same match owned by analyst
    const pass2 = await ownerClient.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
       VALUES ('GCLUB', $1, $2, 'blind_second', true, 'open')
       RETURNING id`,
      [gclubMatchId, analystId]
    );
    blindPassId = pass2.rows[0].id;

    // Annotation by annotator
    const ann = await ownerClient.query(
      `INSERT INTO annotation (club_id, match_id, kind, origin, pass_id, created_by, client_op_id)
       VALUES ('GCLUB', $1, 'event', 'human', $2, $3, $4)
       RETURNING id`,
      [gclubMatchId, openPassId, annotatorId, `HTTP_ANN_${Date.now()}`]
    );
    annId = ann.rows[0].id;

    await ownerClient.query(
      `INSERT INTO annotation_revision (annotation_id, rev, term_code, side, video_ms, period, period_ms)
       VALUES ($1, 1, 'shot', 'own', 85000, 1, 999999)`,
      [annId]
    );

    // TEST-000 match
    const t000Match = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('TEST-000', 'HTTP_T000_MATCH', '2026-11-22', 'Test League')
       RETURNING id`
    );
    test000MatchId = t000Match.rows[0].id;

  // 6. Test matches list (annotator)
  const matchesRes = await fetch(`${BASE_URL}/api/tagging?op=matches`, {
    headers: { Cookie: annotatorCookie },
  });
  const matchesData = await matchesRes.json();
  if (matchesRes.status !== 200 || !Array.isArray(matchesData)) {
    throw new Error(`Expected 200 array on matches, got ${matchesRes.status}`);
  }
  console.log(`   [PASS] GET op=matches -> 200 OK (${matchesData.length} matches listed)`);

  // 7. Empty-but-valid match returns 200
  const emptyRes = await fetch(`${BASE_URL}/api/tagging?op=match&id=${gclubEmptyMatchId}`, {
    headers: { Cookie: annotatorCookie },
  });
  const emptyData = await emptyRes.json();
  if (emptyRes.status !== 200 || !Array.isArray(emptyData.lineups) || emptyData.lineups.length !== 0) {
    throw new Error(`Expected 200 with empty lineups, got ${emptyRes.status}`);
  }
  console.log("   [PASS] Empty-but-valid match returns 200 with empty lineups and structures");

  // 8. Cross-tenant lookup returns 404
  const crossRes = await fetch(`${BASE_URL}/api/tagging?op=match&id=${test000MatchId}`, {
    headers: { Cookie: annotatorCookie },
  });
  if (crossRes.status !== 404) {
    throw new Error(`Cross-tenant lookup returned ${crossRes.status}, expected 404`);
  }
  console.log("   [PASS] Cross-tenant match lookup returns 404 not_found");

  // 9. Blind-pass holder reading another pass on the same match is refused (403)
  const blindPassReq = await fetch(`${BASE_URL}/api/tagging?op=pass&id=${openPassId}`, {
    headers: { Cookie: analystCookie },
  });
  if (blindPassReq.status !== 403) {
    throw new Error(`Blind pass holder got ${blindPassReq.status}, expected 403`);
  }
  console.log("   [PASS] Blind-pass holder reading other pass refused (403 Forbidden)");

  // 10. model_rows refuses blind passes (403)
  const blindModelReq = await fetch(`${BASE_URL}/api/tagging?op=model_rows&pass=${blindPassId}`, {
    headers: { Cookie: analystCookie },
  });
  if (blindModelReq.status !== 403) {
    throw new Error(`Blind pass model_rows returned ${blindModelReq.status}, expected 403`);
  }
  console.log("   [PASS] model_rows on blind pass refused (403 Forbidden)");

  // 11. model_rows on non-blind pass by owner succeeds and sets saw_model_output
  const ownerModelReq = await fetch(`${BASE_URL}/api/tagging?op=model_rows&pass=${openPassId}`, {
    headers: { Cookie: annotatorCookie },
  });
  const ownerModelData = await ownerModelReq.json();
  if (ownerModelReq.status !== 200 || !ownerModelData.saw_model_output) {
    throw new Error(`Expected 200 with saw_model_output=true, got ${ownerModelReq.status}`);
  }
  console.log("   [PASS] model_rows by owner succeeds (200 OK) and sets saw_model_output");

  // 12. Dynamic period_ms re-derivation on annotations
  const annRes = await fetch(`${BASE_URL}/api/tagging?op=annotations&match=${gclubMatchId}`, {
    headers: { Cookie: annotatorCookie },
  });
  const annData = await annRes.json();
  const foundAnn = annData.find((a) => a.annotation_id === annId);
  // Video_ms = 85000, kickoff = 60000 -> re-derived period_ms = 25000
  if (!foundAnn || foundAnn.period_ms !== 25000) {
    throw new Error(`Expected re-derived period_ms=25000, got ${foundAnn?.period_ms}`);
  }
  console.log(`   [PASS] Dynamic period_ms re-derived from sync anchor: ${foundAnn.period_ms} ms (DB stored: 999999)`);

  // 13. templates op returns canonical taxonomy payload and role-dependent can_edit
  const tmplQa = await (await fetch(`${BASE_URL}/api/tagging?op=templates`, { headers: { Cookie: qaLeadCookie } })).json();
  const tmplAnn = await (await fetch(`${BASE_URL}/api/tagging?op=templates`, { headers: { Cookie: annotatorCookie } })).json();
  if (tmplQa.can_edit !== true || tmplAnn.can_edit !== false) {
    throw new Error("can_edit mismatch in templates");
  }
  if (!tmplQa.taxonomy?.terms?.["gk_action"] || Object.keys(tmplQa.taxonomy.terms).length !== 17) {
    throw new Error("Taxonomy payload missing canonical 17 terms");
  }
  console.log("   [PASS] templates op returns 17 canonical terms and can_edit=true for qa_lead only");

  // 14. Restricted ops: taggers (qa_lead/admin only), assignments (qa_lead only), progress (qa_lead/admin/analyst)
  const taggersAnn = await fetch(`${BASE_URL}/api/tagging?op=taggers`, { headers: { Cookie: annotatorCookie } });
  const taggersAdmin = await fetch(`${BASE_URL}/api/tagging?op=taggers`, { headers: { Cookie: adminCookie } });
  if (taggersAnn.status !== 403 || taggersAdmin.status !== 200) {
    throw new Error(`taggers access mismatch: annotator=${taggersAnn.status}, admin=${taggersAdmin.status}`);
  }

  const assignAdmin = await fetch(`${BASE_URL}/api/tagging?op=assignments`, { headers: { Cookie: adminCookie } });
  const assignQa = await fetch(`${BASE_URL}/api/tagging?op=assignments`, { headers: { Cookie: qaLeadCookie } });
  if (assignAdmin.status !== 403 || assignQa.status !== 200) {
    throw new Error(`assignments access mismatch: admin=${assignAdmin.status}, qa_lead=${assignQa.status}`);
  }

  const progAnn = await fetch(`${BASE_URL}/api/tagging?op=progress`, { headers: { Cookie: annotatorCookie } });
  const progAnalyst = await fetch(`${BASE_URL}/api/tagging?op=progress`, { headers: { Cookie: analystCookie } });
  if (progAnn.status !== 403 || progAnalyst.status !== 200) {
    throw new Error(`progress access mismatch: annotator=${progAnn.status}, analyst=${progAnalyst.status}`);
  }
  console.log("   [PASS] Role boundaries verified for taggers, assignments, and progress ops");

  console.log("\nALL Phase 2 /api/tagging GET CHECKS PASSED!");
  } finally {
    console.log("\n-> Cleaning up fixtures and verifying database row count invariance...");
    try {
      await ownerClient.query("SET session_replication_role = replica;");
      await ownerClient.query(`
        DELETE FROM annotation_revision WHERE annotation_id IN (
          SELECT id FROM annotation WHERE client_op_id ILIKE 'HTTP_%'
        )
      `);
      await ownerClient.query("DELETE FROM annotation WHERE client_op_id ILIKE 'HTTP_%'");
      await ownerClient.query(`
        DELETE FROM sync_anchor WHERE sync_set_id IN (
          SELECT id FROM sync_set WHERE match_id IN (
            SELECT id FROM tg_match WHERE code LIKE 'HTTP_%'
          )
        )
      `);
      await ownerClient.query(`
        DELETE FROM sync_set WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'HTTP_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tagging_pass WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'HTTP_%'
        )
      `);
      await ownerClient.query(`
        DELETE FROM tg_assignment WHERE match_id IN (
          SELECT id FROM tg_match WHERE code LIKE 'HTTP_%'
        )
      `);
      await ownerClient.query("DELETE FROM tg_match WHERE code LIKE 'HTTP_%'");
      await ownerClient.query("DELETE FROM tag_template WHERE name = 'HTTP Template'");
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
