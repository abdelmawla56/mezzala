#!/usr/bin/env node
/**
 * scripts/video-check.mjs
 * Validates /api/media endpoint under Pack Phase 1 rules.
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
    throw new Error(`Database row counts differed after video-check run!\n  ${diffs.join("\n  ")}`);
  }
}

async function run() {
  console.log("=== Running video-check.mjs (Phase 1 API) ===");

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

    // 1. Anonymous GET -> 401
    const anonRes = await fetch(`${BASE_URL}/api/media?op=status`);
    if (anonRes.status !== 401) {
      throw new Error(`Anonymous access returned ${anonRes.status}, expected 401`);
    }
    console.log("   [PASS] Anonymous GET /api/media -> 401 Unauthorized");

    // 2. Sign in as coach
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "coach@mezzala.test", password: "Password123!" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";

    // 3. Authenticated without op -> 400 missing_op
    const noOp = await fetch(`${BASE_URL}/api/media`, {
      headers: { Cookie: cookie },
    });
    const noOpData = await noOp.json();
    if (noOp.status !== 400 || noOpData.error !== "missing_op") {
      throw new Error(`Expected 400 missing_op, got ${noOp.status}`);
    }
    console.log("   [PASS] Authenticated GET without op -> 400 missing_op");

    // 4. Authenticated with unknown op -> 400 unknown_op
    const opRes = await fetch(`${BASE_URL}/api/media?op=nonexistent_op`, {
      headers: { Cookie: cookie },
    });
    const opData = await opRes.json();
    if (opRes.status !== 400 || opData.error !== "unknown_op") {
      throw new Error(`Expected 400 unknown_op, got ${opRes.status}`);
    }
    console.log("   [PASS] Authenticated GET with unknown op -> 400 unknown_op");

    // 5. Authenticated status on missing asset -> 404 not_found
    const stRes = await fetch(`${BASE_URL}/api/media?op=status&asset_id=999999`, {
      headers: { Cookie: cookie },
    });
    const stData = await stRes.json();
    if (stRes.status !== 404 || stData.error !== "not_found") {
      throw new Error(`Expected 404 not_found, got ${stRes.status}`);
    }
    console.log("   [PASS] Authenticated GET status for missing asset -> 404 not_found");

    console.log("ALL video-check.mjs CHECKS PASSED!");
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
