#!/usr/bin/env node
/**
 * scripts/db-test-reset.mjs
 * Drops and recreates mezzala_test in the same Postgres container, runs all migrations,
 * seeds mezzala_test, and ensures the mezzala-media-test MinIO bucket exists.
 * Never touches mezzala_gclub (the working dev database) or mezzala-media.
 */

import { readFileSync, existsSync } from "node:fs";
import { execSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const envTestPath = path.resolve(webDir, process.env.MZ_TEST_ENV_FILE || ".env.test.local");

function parseEnvFile(filePath) {
  if (!existsSync(filePath)) throw new Error(`Missing ${filePath}`);
  const parsed = {};
  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 0) continue;
    parsed[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
  }
  return parsed;
}

const testEnv = parseEnvFile(envTestPath);
const ownerUrl = testEnv.DATABASE_URL_OWNER;
if (!ownerUrl || !ownerUrl.endsWith("/mezzala_test")) {
  throw new Error(`Refusing to reset: DATABASE_URL_OWNER must target /mezzala_test (got: ${ownerUrl})`);
}
const effectiveS3Bucket = testEnv.S3_BUCKET ?? process.env.S3_BUCKET;
if (effectiveS3Bucket !== "mezzala-media-test") {
  throw new Error(`Refusing to reset: S3_BUCKET must be mezzala-media-test (got: ${effectiveS3Bucket})`);
}

// Connect to the default 'postgres' maintenance DB on the same server
const maintUrl = ownerUrl.replace(/\/mezzala_test$/, "/postgres");

async function run() {
  console.log("=== db:test:reset (Isolated Test Environment) ===");
  const pool = new pg.Pool({ connectionString: maintUrl, max: 1 });
  try {
    console.log("1. Dropping and recreating database mezzala_test...");
    await pool.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = 'mezzala_test' AND pid <> pg_backend_pid()`
    );
    await pool.query(`DROP DATABASE IF EXISTS mezzala_test`);
    await pool.query(`CREATE DATABASE mezzala_test OWNER mezzala`);
    // Ensure mz_app and mz_worker can connect to mezzala_test
    await pool.query(`GRANT ALL PRIVILEGES ON DATABASE mezzala_test TO mezzala`);
    await pool.query(`GRANT CONNECT ON DATABASE mezzala_test TO mz_app`);
    await pool.query(`GRANT CONNECT ON DATABASE mezzala_test TO mz_worker`);
  } finally {
    await pool.end();
  }

  console.log("2. Applying migrations to mezzala_test via dbmate...");
  const pgPass = new URL(ownerUrl).password;
  const rawCompose = path.resolve(repoRoot, "infra/docker-compose.yml");
  const isWin = process.platform === "win32";
  const composeFile = isWin
    ? rawCompose.replace(/^([A-Za-z]):/, (_, d) => `/mnt/${d.toLowerCase()}`).replace(/\\/g, "/")
    : rawCompose;
  const dockerCmd = isWin ? "wsl docker" : "docker";
  const dbmateUrl = `postgres://mezzala:${pgPass}@db:5432/mezzala_test?sslmode=disable`;
  execSync(
    `${dockerCmd} compose -f "${composeFile}" run --rm -e DATABASE_URL="${dbmateUrl}" migrate up`,
    { stdio: "inherit", cwd: repoRoot }
  );

  console.log("3. Seeding mezzala_test...");
  execSync(`node scripts/db-seed.mjs`, {
    stdio: "inherit",
    cwd: webDir,
    env: { ...process.env, ...testEnv, MZ_ENV_FILE: ".env.test.local" },
  });

  console.log("4. Ensuring test bucket mezzala-media-test...");
  execSync(`node scripts/ensure-bucket.mjs`, {
    stdio: "inherit",
    cwd: webDir,
    env: { ...process.env, ...testEnv, MZ_ENV_FILE: ".env.test.local" },
  });

  console.log("=== db:test:reset complete ===");
}

run().catch((err) => {
  console.error("db:test:reset failed:", err);
  process.exit(1);
});
