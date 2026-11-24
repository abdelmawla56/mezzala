#!/usr/bin/env node
/**
 * scripts/video-check.mjs
 * Validates /api/media endpoint under Pack Phase 1 rules.
 */

import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, "../.env.local");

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

async function run() {
  console.log("=== Running video-check.mjs (Phase 1 API) ===");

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

  // 4. Authenticated with op -> 501 not_implemented (Phase 1 stub)
  const opRes = await fetch(`${BASE_URL}/api/media?op=status&asset_id=1`, {
    headers: { Cookie: cookie },
  });
  const opData = await opRes.json();
  if (opRes.status !== 501 || opData.error !== "not_implemented") {
    throw new Error(`Expected 501 not_implemented, got ${opRes.status}`);
  }
  console.log("   [PASS] Authenticated GET with op -> 501 not_implemented (Phase 1 stub)");

  console.log("ALL video-check.mjs CHECKS PASSED!");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
