// apps/web/vitest.setup.ts
// Load .env.test.local before any test module imports db.ts or s3.ts so Vitest
// always runs against the isolated test database (mezzala_test) and test bucket (mezzala-media-test).
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";

const envTestPath = path.resolve(__dirname, ".env.test.local");
if (!existsSync(envTestPath)) {
  throw new Error(`Vitest requires isolated test env file at ${envTestPath}`);
}
for (const line of readFileSync(envTestPath, "utf8").split("\n")) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) continue;
  const eq = trimmed.indexOf("=");
  if (eq < 0) continue;
  const key = trimmed.slice(0, eq).trim();
  const val = trimmed.slice(eq + 1).trim();
  process.env[key] = val;
}
process.env.MZ_ENV_FILE = ".env.test.local";
