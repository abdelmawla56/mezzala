#!/usr/bin/env node
/**
 * scripts/tagging-check.mjs
 * Validates /api/tagging endpoint under Pack Phase 1 rules.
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
  console.log("=== Running tagging-check.mjs (Phase 1 API) ===");

  // 1. Anonymous GET -> 401
  const anonRes = await fetch(`${BASE_URL}/api/tagging?op=matches`);
  if (anonRes.status !== 401) {
    throw new Error(`Anonymous access returned ${anonRes.status}, expected 401`);
  }
  console.log("   [PASS] Anonymous GET /api/tagging -> 401 Unauthorized");

  // 2. Sign in as analyst
  const loginRes = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "analyst@mezzala.test", password: "Password123!" }),
  });
  const cookie = loginRes.headers.get("set-cookie")?.split(";")[0] || "";

  // 3. Authenticated GET without op -> 400 missing_op
  const noOpRes = await fetch(`${BASE_URL}/api/tagging`, {
    headers: { Cookie: cookie },
  });
  const noOpData = await noOpRes.json();
  if (noOpRes.status !== 400 || noOpData.error !== "missing_op") {
    throw new Error(`Expected 400 missing_op, got ${noOpRes.status}: ${JSON.stringify(noOpData)}`);
  }
  console.log("   [PASS] Authenticated GET without op -> 400 missing_op");

  // 4. Authenticated GET with op -> 501 not_implemented (Phase 1 stub)
  const opRes = await fetch(`${BASE_URL}/api/tagging?op=matches`, {
    headers: { Cookie: cookie },
  });
  const opData = await opRes.json();
  if (opRes.status !== 501 || opData.error !== "not_implemented") {
    throw new Error(`Expected 501 not_implemented, got ${opRes.status}: ${JSON.stringify(opData)}`);
  }
  console.log("   [PASS] Authenticated GET with op -> 501 not_implemented (Phase 1 stub)");

  // 5. Authenticated POST without op -> 400 missing_op
  const noOpPost = await fetch(`${BASE_URL}/api/tagging`, {
    method: "POST",
    headers: { Cookie: cookie, "Content-Type": "application/json" },
    body: JSON.stringify({}),
  });
  const noOpPostData = await noOpPost.json();
  if (noOpPost.status !== 400 || noOpPostData.error !== "missing_op") {
    throw new Error(`Expected 400 missing_op on POST, got ${noOpPost.status}`);
  }
  console.log("   [PASS] Authenticated POST without op -> 400 missing_op");

  console.log("ALL tagging-check.mjs CHECKS PASSED!");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
