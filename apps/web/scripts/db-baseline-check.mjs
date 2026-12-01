#!/usr/bin/env node
/**
 * scripts/db-baseline-check.mjs
 * Asserts exact seeded row counts on a clean database (Phase 3-fix requirement 3).
 *
 * Verifies that the database has exactly the seeded rows and zero debris from test runs.
 * Exports BASELINE_SEEDED_COUNTS for use by check scripts to ensure they fail if more
 * rows than the seed plus check's own fixtures are detected at start.
 */

import "./load-test-env.mjs";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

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

const { DATABASE_URL_OWNER } = process.env;
if (!DATABASE_URL_OWNER) {
  console.error("Missing DATABASE_URL_OWNER in environment");
  process.exit(1);
}

export const BASELINE_SEEDED_COUNTS = {
  // Config & Seeded
  mz_tenant_tables: 42,
  mz_rls_exempt: 12,
  schema_migrations: 16,
  tenant: 2,
  taxonomy_version: 1,
  taxonomy_term: 17,
  users: 8,
  squad_member: 40,
  ai_model: 2,

  // All other tables must have exactly 0 rows on a clean baseline
  adjudication: 0,
  agreement_run: 0,
  ai_model_gate: 0,
  ai_model_threshold: 0,
  analysis_run: 0,
  annotation: 0,
  annotation_revision: 0,
  audit_log: 0,
  counting_assignment: 0,
  event_snapshot: 0,
  ip_rate_limit: 0,
  login_lockout: 0,
  match_signoff: 0,
  match_video: 0,
  media_asset: 0,
  media_derivative: 0,
  media_exclusion: 0,
  media_gap: 0,
  media_job: 0,
  model_run: 0,
  playlist: 0,
  playlist_comment: 0,
  playlist_item: 0,
  playlist_share: 0,
  qa_decision: 0,
  qa_pending_signature: 0,
  qa_sample_policy: 0,
  qa_tolerance: 0,
  rights_record: 0,
  sessions: 0,
  sync_anchor: 0,
  sync_set: 0,
  tag_template: 0,
  tag_template_version: 0,
  tagger_profile: 0,
  tagging_pass: 0,
  tenant_flag: 0,
  tg_assignment: 0,
  tg_coverage: 0,
  tg_direction: 0,
  tg_invite: 0,
  tg_lineup: 0,
  tg_match: 0,
  tg_match_status: 0,
  tg_minors: 0,
  tg_team: 0,
  tg_timeline: 0,
  verify_state: 0,
};

export async function getTableCounts(client) {
  const { rows } = await client.query(`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
    ORDER BY table_name;
  `);
  const counts = {};
  for (const { table_name } of rows) {
    const safeIdent = `"${String(table_name).replace(/"/g, '""')}"`;
    const res = await client.query(`SELECT count(*) FROM public.${safeIdent}`);
    counts[table_name] = Number(res.rows[0].count);
  }
  return counts;
}

export function assertNoDebris(currentCounts, allowedFixtures = {}) {
  const violations = [];
  for (const [table, actual] of Object.entries(currentCounts)) {
    const baseline = Object.hasOwn(BASELINE_SEEDED_COUNTS, table) ? BASELINE_SEEDED_COUNTS[table] : 0;
    const allowedExtra = Object.hasOwn(allowedFixtures, table) ? allowedFixtures[table] : 0;
    const maxAllowed = baseline + allowedExtra;
    if (actual > maxAllowed) {
      violations.push(
        `Table '${table}' has ${actual} rows (expected max ${maxAllowed}: baseline=${baseline}, allowedExtra=${allowedExtra})`
      );
    }
  }
  if (violations.length > 0) {
    throw new Error(
      `Database debris detected! Pre-check asserted that table counts do not exceed seed:\n  ${violations.join("\n  ")}`
    );
  }
}

async function run() {
  console.log("=== Running db-baseline-check.mjs (Seed & Zero Debris Assertions) ===");
  const pool = new pg.Pool({ connectionString: DATABASE_URL_OWNER, max: 2 });
  const client = await pool.connect();

  try {
    const counts = await getTableCounts(client);
    console.log(`   Auditing row counts across all ${Object.keys(counts).length} tables...`);

    const mismatches = [];
    for (const [table, expected] of Object.entries(BASELINE_SEEDED_COUNTS)) {
      if (!Object.hasOwn(counts, table)) {
        mismatches.push(`Missing expected table: ${table}`);
        continue;
      }
      const actual = counts[table];
      if (actual !== expected) {
        mismatches.push(`${table}: actual=${actual}, expected=${expected}`);
      }
    }

    // Verify no untracked extra tables exist
    for (const table of Object.keys(counts)) {
      if (!Object.hasOwn(BASELINE_SEEDED_COUNTS, table)) {
        mismatches.push(`Untracked table: ${table} (count: ${counts[table]})`);
      }
    }

    if (mismatches.length > 0) {
      console.error("   [FAIL] Baseline counts do not match expected seeded state:\n  " + mismatches.join("\n  "));
      process.exit(1);
    }

    console.log("   [PASS] Clean baseline verified:");
    console.log(`     - Tenants: ${counts.tenant}`);
    console.log(`     - Users: ${counts.users}`);
    console.log(`     - Taxonomy: ${counts.taxonomy_version} version, ${counts.taxonomy_term} canonical terms`);
    console.log(`     - Squad members: ${counts.squad_member}`);
    console.log(`     - AI models: ${counts.ai_model}`);
    console.log(`     - Zero debris in all 47 other tables (tg_match: 0, audit_log: 0, annotation: 0, etc.)`);
  } finally {
    client.release();
    await pool.end();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  run().catch((err) => {
    console.error("FAIL:", err.stack || err);
    process.exit(1);
  });
}
