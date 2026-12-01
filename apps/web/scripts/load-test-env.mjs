// apps/web/scripts/load-test-env.mjs
// Imported first by every check script so .env.test.local is loaded into process.env
// before any static ESM imports (e.g. lib/db.ts, lib/storage/s3.ts) are evaluated.
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envTestPath = path.resolve(__dirname, "../.env.test.local");

if (!existsSync(envTestPath)) {
  throw new Error(`Missing isolated test env file at ${envTestPath}`);
}

process.env.MZ_ENV_FILE = ".env.test.local";
for (const line of readFileSync(envTestPath, "utf8").split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eq = trimmed.indexOf("=");
  if (eq < 0) continue;
  const key = trimmed.slice(0, eq).trim();
  const val = trimmed.slice(eq + 1).trim();
  process.env[key] = val;
}
