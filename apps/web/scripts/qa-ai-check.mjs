#!/usr/bin/env node
/**
 * scripts/qa-ai-check.mjs
 * Validates /api/qa and /api/ai-tagging endpoints under Pack Phase 1 & 4a rules.
 * Enforces zero debris and table count invariance.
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
    throw new Error(`Database row counts differed after qa-ai-check run!\n  ${diffs.join("\n  ")}`);
  }
}

async function run() {
  console.log("=== Running qa-ai-check.mjs (Phase 1 & 4a API) ===");

  const ownerClient = await ownerPool.connect();
  let countsBefore;
  let maxAuditId;
  let initialTokens = [];
  let cleanupArmed = false;

  try {
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);

    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);
    cleanupArmed = true;

    // 1. Sign in as qa_lead
    const qaLeadRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
    });
    const qaCookie = qaLeadRes.headers.get("set-cookie")?.split(";")[0] || "";

    // 2. Sign in as player
    const playerRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "player@mezzala.test", password: "Password123!" }),
    });
    const playerCookie = playerRes.headers.get("set-cookie")?.split(";")[0] || "";

    // 3. Player accessing /api/qa -> 403 Forbidden
    const playerQa = await fetch(`${BASE_URL}/api/qa?op=home`, {
      headers: { Cookie: playerCookie },
    });
    if (playerQa.status !== 403) {
      throw new Error(`Player accessing QA returned ${playerQa.status}, expected 403`);
    }
    console.log("   [PASS] Player accessing /api/qa -> 403 Forbidden");

    // 4. QA Lead accessing /api/qa GET op=home -> 200 OK (Phase 4a implementation)
    const qaLeadQa = await fetch(`${BASE_URL}/api/qa?op=home`, {
      headers: { Cookie: qaCookie },
    });
    if (qaLeadQa.status !== 200) {
      throw new Error(`QA Lead accessing QA home returned ${qaLeadQa.status}, expected 200`);
    }
    console.log("   [PASS] QA Lead accessing /api/qa?op=home -> 200 OK");

    // 5. QA Lead accessing /api/qa POST op=run without match_id/snapshot_id -> 400 invalid_request
    const qaLeadPostRun = await fetch(`${BASE_URL}/api/qa`, {
      method: "POST",
      headers: { Cookie: qaCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "run" }),
    });
    if (qaLeadPostRun.status !== 400) {
      throw new Error(`QA Lead POST op=run (empty body) returned ${qaLeadPostRun.status}, expected 400`);
    }
    console.log("   [PASS] QA Lead POST /api/qa op=run (empty body) -> 400 invalid_request");

    // 6. AI Tagging anonymous -> 401, authenticated without vendor -> 409 no_vendor
    const anonAi = await fetch(`${BASE_URL}/api/ai-tagging?op=run`);
    if (anonAi.status !== 401) {
      throw new Error(`Anonymous GET /api/ai-tagging returned ${anonAi.status}, expected 401`);
    }
    console.log("   [PASS] Anonymous GET /api/ai-tagging?op=run -> 401 Unauthorized");

    const aiGet = await fetch(`${BASE_URL}/api/ai-tagging?op=run`, {
      headers: { Cookie: qaCookie },
    });
    const aiGetData = await aiGet.json();
    if (aiGet.status !== 409 || aiGetData.error !== "no_vendor") {
      throw new Error(`AI tagging returned ${aiGet.status}: ${JSON.stringify(aiGetData)}, expected 409 no_vendor`);
    }
    if (!aiGetData.error_ar) {
      throw new Error("AI tagging response missing error_ar bilingual translation");
    }
    console.log("   [PASS] GET /api/ai-tagging -> 409 no_vendor (bilingual response verified)");

    const aiPost = await fetch(`${BASE_URL}/api/ai-tagging`, {
      method: "POST",
      headers: { Cookie: qaCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ op: "propose" }),
    });
    const aiPostData = await aiPost.json();
    if (aiPost.status !== 409 || aiPostData.error !== "no_vendor") {
      throw new Error(`AI tagging POST returned ${aiPost.status}, expected 409 no_vendor`);
    }
    console.log("   [PASS] POST /api/ai-tagging -> 409 no_vendor");

    console.log("ALL qa-ai-check.mjs CHECKS PASSED!");
  } finally {
    try {
      if (cleanupArmed) {
        try {
          await ownerClient.query("SET session_replication_role = replica;");
          if (maxAuditId !== undefined) {
            await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
          }
          if (initialTokens.length > 0) {
            await ownerClient.query("DELETE FROM sessions WHERE token_hash != ALL($1::text[])", [initialTokens]);
          } else {
            await ownerClient.query("DELETE FROM sessions");
          }
          await ownerClient.query("SET session_replication_role = DEFAULT;");
        } catch (e) {
          console.error("Cleanup error:", e.message);
        }

        const countsAfter = await getTableCounts(ownerClient);
        assertCountsMatch(countsBefore, countsAfter);
        console.log(`   [PASS] Table row counts before and after are identical across all ${Object.keys(countsBefore).length} tables`);
      }
    } finally {
      ownerClient.release();
      await ownerPool.end();
    }
  }
}

run().catch(async (err) => {
  console.error(err);
  await ownerPool.end().catch(() => {});
  process.exit(1);
});
