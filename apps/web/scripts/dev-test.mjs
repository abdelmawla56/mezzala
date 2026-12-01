#!/usr/bin/env node
/**
 * scripts/dev-test.mjs
 * Launches the isolated Next.js test server on port 3601 with .env.test.local
 * injected into process.env (pointing to mezzala_test + mezzala-media-test).
 * Next.js does not overwrite existing process.env variables with .env.local.
 */

import { readFileSync, existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const webDir = path.resolve(__dirname, "..");
const envTestPath = path.resolve(webDir, ".env.test.local");

if (!existsSync(envTestPath)) {
  console.error(`Missing ${envTestPath}`);
  process.exit(1);
}

const testEnv = {};
for (const line of readFileSync(envTestPath, "utf8").split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eq = trimmed.indexOf("=");
  if (eq < 0) continue;
  testEnv[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
}

console.log(`Starting isolated test server on port 3601 (DB=${testEnv.DATABASE_URL?.split("/").pop()}, S3=${testEnv.S3_BUCKET})...`);

const child = spawn("npx", ["next", "dev", "-p", "3601"], {
  cwd: webDir,
  env: { ...process.env, ...testEnv, MZ_ENV_FILE: ".env.test.local", NEXT_DIST_DIR: ".next-test" },
  stdio: "inherit",
  shell: true,
});

child.on("exit", (code) => process.exit(code ?? 0));
