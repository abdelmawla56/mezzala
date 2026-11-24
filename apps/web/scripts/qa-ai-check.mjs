#!/usr/bin/env node
/**
 * scripts/qa-ai-check.mjs
 * Validates /api/qa and /api/ai-tagging endpoints under Pack Phase 1 rules.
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
  console.log("=== Running qa-ai-check.mjs (Phase 1 API) ===");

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

  // 4. QA Lead accessing /api/qa -> 501 not_implemented (Phase 1 stub)
  const qaLeadQa = await fetch(`${BASE_URL}/api/qa?op=home`, {
    headers: { Cookie: qaCookie },
  });
  if (qaLeadQa.status !== 501) {
    throw new Error(`QA Lead accessing QA returned ${qaLeadQa.status}, expected 501`);
  }
  console.log("   [PASS] QA Lead accessing /api/qa -> 501 not_implemented (role allowed)");

  // 5. AI Tagging in club tenant without vendor -> 409 no_vendor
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
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
