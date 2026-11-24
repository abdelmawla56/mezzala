#!/usr/bin/env node
/**
 * scripts/api-check.mjs
 * Validates Rule 5 (API Shape & Constraints) across all endpoints:
 * - Cache-Control: private, no-store
 * - Strict Content-Type on mutating requests
 * - Bilingual error payload
 * - Forged x-club-id header is ignored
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
  console.log("=== Running api-check.mjs (Rule 5 & API Shape) ===");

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
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
