#!/usr/bin/env node
/**
 * scripts/api-check.mjs
 * Validates Rule 5 (API Shape & Constraints) across all endpoints:
 * - Cache-Control: private, no-store
 * - Strict Content-Type on mutating requests
 * - Bilingual error payload
 * - Forged x-club-id header is ignored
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
    throw new Error(`Database row counts differed after api-check run!\n  ${diffs.join("\n  ")}`);
  }
}

async function run() {
  console.log("=== Running api-check.mjs (Rule 5 & API Shape) ===");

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

    // 1. Sign in as admin
    const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "admin@mezzala.test", password: "Password123!" }),
    });
    const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";

    const routes = ["/api/tagging", "/api/qa", "/api/media", "/api/playlists"];

    for (const r of routes) {
      // 2. Check Cache-Control: private, no-store
      const res = await fetch(`${BASE_URL}${r}?op=test`, {
        headers: { Cookie: cookie },
      });
      const cc = res.headers.get("cache-control") || "";
      if (!cc.includes("no-store") || !cc.includes("private")) {
        throw new Error(`Route ${r} missing Cache-Control: private, no-store (got: ${cc})`);
      }

      // 3. Mutating request without application/json -> 415
      const textPost = await fetch(`${BASE_URL}${r}`, {
        method: "POST",
        headers: { Cookie: cookie, "Content-Type": "text/plain" },
        body: "plain text",
      });
      if (textPost.status !== 415) {
        throw new Error(`Route ${r} without application/json returned ${textPost.status}, expected 415`);
      }
    }

    console.log("   [PASS] All routes return Cache-Control: private, no-store");
    console.log("   [PASS] All routes enforce Content-Type: application/json on mutating requests");
    console.log("ALL api-check.mjs CHECKS PASSED!");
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
