#!/usr/bin/env node
/**
 * db-seed.mjs
 * Seeds baseline tenants, taxonomy mz-pilot-v0.1, role-spread test accounts,
 * synthetic squad rosters, and AI models.
 * Uses DATABASE_URL_OWNER.
 *
 * Advisory lock key: 7483921 (stable; derived from 'mz_seed')
 * Produces: seed-accounts.local.md (git-ignored)
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import bcrypt from "bcryptjs";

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

if (!process.env.DATABASE_URL_OWNER) {
  console.error("DATABASE_URL_OWNER is not set");
  process.exit(1);
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL_OWNER,
  max: 2,
});

const ADVISORY_LOCK = 7483921;

const TENANTS = [
  { id: "GCLUB", name: "Golden Club", name_ar: "النادي الذهبي", is_test: false },
  { id: "TEST-000", name: "Test Tenant", name_ar: "نادي الاختبار", is_test: true },
];

const TAXONOMY_TERMS = [
  // 14 Event terms (Pack §3.2, pages 48–50)
  { code: "pass", kind: "event", family: "possession", label_en: "Pass", label_ar: "تمريرة", def_en: "A deliberate kick, header or throw meant for a teammate", def_ar: "ركلة أو ضربة رأس أو رمية متعمدة لزميل", pack_ref: "Pack §3.2, p. 48" },
  { code: "shot", kind: "event", family: "attack", label_en: "Shot", label_ar: "تسديدة", def_en: "An attempt to score with a legal body part", def_ar: "محاولة لتسجيل هدف بجزء مسموح به من الجسم", pack_ref: "Pack §3.2, p. 48" },
  { code: "own_goal", kind: "event", family: "attack", label_en: "Own Goal", label_ar: "هدف في مرماه", def_en: "The ball goes into a team's own net off one of its players", def_ar: "دخول الكرة شباك الفريق عن طريق أحد لاعبيه", pack_ref: "Pack §3.2, p. 48" },
  { code: "carry", kind: "event", family: "possession", label_en: "Carry", label_ar: "حمل الكرة", def_en: "Controlled movement with the ball at the feet", def_ar: "التحرك بالكرة تحت السيطرة عند القدمين", pack_ref: "Pack §3.2, p. 49" },
  { code: "take_on", kind: "event", family: "attack", label_en: "Take-on", label_ar: "مراوغة", def_en: "An attempt to beat a specific opponent while keeping the ball", def_ar: "محاولة تجاوز مدافع مع الحفاظ على الكرة", pack_ref: "Pack §3.2, p. 49" },
  { code: "tackle", kind: "event", family: "defense", label_en: "Tackle", label_ar: "تدخل / افتكاك", def_en: "A challenge on an opponent in control of the ball", def_ar: "محاولة استخلاص الكرة من منافس مستحوذ", pack_ref: "Pack §3.2, p. 49" },
  { code: "interception", kind: "event", family: "defense", label_en: "Interception", label_ar: "اعتراض", def_en: "Playing an opponent's pass while it travels", def_ar: "قطع مسار تمريرة المنافس أثناء تحركها", pack_ref: "Pack §3.2, p. 49" },
  { code: "block", kind: "event", family: "defense", label_en: "Block", label_ar: "اعتراض تسديدة/عرضية", def_en: "A ball struck by an opponent hits a player in its path", def_ar: "اصطدام الكرة بمسار لاعب مدافع", pack_ref: "Pack §3.2, p. 49" },
  { code: "clearance", kind: "event", family: "defense", label_en: "Clearance", label_ar: "تشتيت", def_en: "The ball is played away from danger with no identifiable recipient", def_ar: "إبعاد الكرة بعيداً عن منطقة الخطر دون زميل محدد", pack_ref: "Pack §3.2, p. 49" },
  { code: "recovery", kind: "event", family: "possession", label_en: "Recovery", label_ar: "استعادة كرة تائهة", def_en: "Gaining control of a loose ball", def_ar: "استعادة السيطرة على كرة حرة", pack_ref: "Pack §3.2, p. 49" },
  { code: "aerial_duel", kind: "event", family: "duel", label_en: "Aerial Duel", label_ar: "صراع هوائي", def_en: "Two players contest a ball in the air", def_ar: "تنافس لاعبين على كرة هوائية", pack_ref: "Pack §3.2, p. 49" },
  { code: "foul", kind: "event", family: "discipline", label_en: "Foul", label_ar: "مخالفة", def_en: "A foul as given by the referee", def_ar: "خطأ محتسب من قبل الحكم", pack_ref: "Pack §3.2, p. 50" },
  { code: "gk_action", kind: "event", family: "goalkeeping", label_en: "Goalkeeper Action", label_ar: "حركة حارس المرمى", def_en: "A goalkeeper's handling or sweeping action", def_ar: "تدخل أو تصدي من حارس المرمى", pack_ref: "Pack §3.2, p. 50" },
  { code: "miscontrol", kind: "event", family: "possession", label_en: "Miscontrol", label_ar: "فقدان السيطرة", def_en: "A player in control loses the ball through their own touch", def_ar: "فقدان السيطرة على الكرة بلمسة غير دقيقة", pack_ref: "Pack §3.2, p. 50" },

  // 3 Interval terms (Pack §3.3, p. 50)
  { code: "pressure", kind: "interval", family: "defense", label_en: "Pressure", label_ar: "ضغط فردي", def_en: "One player closing down an opponent receiving or carrying the ball", def_ar: "محاصرة لاعب منافس مستحوذ على الكرة", pack_ref: "Pack §3.3, p. 50" },
  { code: "team_press", kind: "interval", family: "defense", label_en: "Team Press", label_ar: "ضغط جماعي", def_en: "A team-level coordinated press", def_ar: "ضغط جماعي منظم من عدة لاعبين", pack_ref: "Pack §3.3, p. 50" },
  { code: "phase", kind: "interval", family: "tactical", label_en: "Phase", label_ar: "مرحلة تكتيكية", def_en: "The team-of-interest's tactical phase from the 13-phase list", def_ar: "المرحلة التكتيكية للفريق من قائمة الـ 13 مرحلة", pack_ref: "Pack §3.3, p. 50" },
];

const SEED_USERS = [
  { email: "admin@mezzala.test", role: "admin", name: "System Admin", name_ar: "مدير النظام", shirt: null },
  { email: "coach@mezzala.test", role: "coach", name: "Head Coach", name_ar: "المدير الفني", shirt: null },
  { email: "td@mezzala.test", role: "td", name: "Technical Director", name_ar: "المدير الرياضي", shirt: null },
  { email: "analyst@mezzala.test", role: "analyst", name: "Lead Analyst", name_ar: "محلل الأداء", shirt: null },
  { email: "board@mezzala.test", role: "board", name: "Board Member", name_ar: "عضو مجلس الإدارة", shirt: null },
  { email: "player@mezzala.test", role: "player", name: "First Team Player", name_ar: "لاعب الفريق الأول", shirt: 10 },
  { email: "annotator1@mezzala.test", role: "annotator", name: "Annotator One", name_ar: "مسجل البيانات ١", shirt: null },
  { email: "qalead@mezzala.test", role: "qa_lead", name: "QA Lead", name_ar: "مسؤول الجودة", shirt: null },
];

const DEFAULT_PASSWORD = "Password123!";

async function main() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [ADVISORY_LOCK]);

    console.log("-> 1. Seeding tenants...");
    for (const t of TENANTS) {
      await client.query(
        `INSERT INTO tenant (id, name, name_ar, is_test) VALUES ($1, $2, $3, $4)
         ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, name_ar = EXCLUDED.name_ar, is_test = EXCLUDED.is_test`,
        [t.id, t.name, t.name_ar, t.is_test]
      );
    }
    console.log(`   Tenants seeded: ${TENANTS.map((t) => t.id).join(", ")}`);

    console.log("-> 2. Seeding taxonomy mz-pilot-v0.1...");
    const taxRes = await client.query(
      `INSERT INTO taxonomy_version (version, status)
       VALUES ('mz-pilot-v0.1', 'draft')
       ON CONFLICT (version) DO UPDATE SET status = EXCLUDED.status
       RETURNING id`
    );
    const taxVerId = taxRes.rows[0].id;

    console.log("   Seeding taxonomy terms (Pack §3.2 & §3.3):");
    let sortOrder = 1;
    for (const term of TAXONOMY_TERMS) {
      await client.query(
        `INSERT INTO taxonomy_term (taxonomy_version_id, code, kind, family, label_en, label_ar, def_en, def_ar, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (taxonomy_version_id, code) DO NOTHING`,
        [taxVerId, term.code, term.kind, term.family, term.label_en, term.label_ar, term.def_en, term.def_ar, sortOrder++]
      );
      console.log(`   [${term.kind.toUpperCase()}] code: "${term.code}" (family: ${term.family}) — ${term.pack_ref}`);
    }
    console.log(`   Total taxonomy terms seeded: ${TAXONOMY_TERMS.length}`);

    console.log("-> 3. Seeding role-spread users (bcrypt hashes, users has NO club_id)...");
    const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 10);
    const accounts = [];

    for (const u of SEED_USERS) {
      const res = await client.query(
        `INSERT INTO users (email, name, name_ar, role, shirt, password_hash)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (email) DO UPDATE SET
           name = EXCLUDED.name,
           name_ar = EXCLUDED.name_ar,
           role = EXCLUDED.role,
           shirt = EXCLUDED.shirt,
           password_hash = EXCLUDED.password_hash
         RETURNING id`,
        [u.email, u.name, u.name_ar, u.role, u.shirt, passwordHash]
      );
      accounts.push({ id: res.rows[0].id, email: u.email, role: u.role, name: u.name, password: DEFAULT_PASSWORD });
    }

    console.log("-> 4. Seeding synthetic squad rosters for GCLUB and TEST-000...");
    for (const t of TENANTS) {
      for (let i = 1; i <= 20; i++) {
        const shirt = i;
        const code = `SYNTH_${t.id}_${shirt.toString().padStart(2, "0")}`;
        const name = `Synthetic Player ${shirt} (${t.id})`;
        const name_ar = `لاعب اصطناعي ${shirt} (${t.id})`;
        const pos = i === 1 ? "GK" : i <= 6 ? "DF" : i <= 14 ? "MF" : "FW";
        await client.query(
          `INSERT INTO squad_member (club_id, code, name, name_ar, shirt, position)
           VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT DO NOTHING`,
          [t.id, code, name, name_ar, shirt, pos]
        );
      }
    }
    console.log("   Synthetic squad members seeded (20 per tenant, clearly synthetic).");

    console.log("-> 5. Seeding AI models (test_replay adapter)...");
    for (const t of TENANTS) {
      await client.query(
        `INSERT INTO ai_model (club_id, name, adapter, supported_terms)
         VALUES ($1, 'test_replay', 'test_replay', ARRAY['pass','shot'])
         ON CONFLICT DO NOTHING`,
        [t.id]
      );
    }

    await client.query("COMMIT");

    // Write seed-accounts.local.md
    const mdPath = path.resolve(__dirname, "../../../seed-accounts.local.md");
    const mdLines = [
      "# Seed Accounts (LOCAL DEV — DO NOT COMMIT)",
      "",
      "> Generated by scripts/db-seed.mjs. Git-ignored. Password authenticated via bcrypt.",
      "",
      "| Email | Role | Name | Password |",
      "|---|---|---|---|",
    ];
    for (const acc of accounts) {
      mdLines.push(`| \`${acc.email}\` | \`${acc.role}\` | ${acc.name} | \`${acc.password}\` |`);
    }
    mdLines.push("");
    mdLines.push("## Notes");
    mdLines.push("- Users have NO club_id column in database (Pack §5.1 / Rule 3).");
    mdLines.push("- Tenant context is resolved at request time via `tenantFor(user, requested)` (§5.2).");
    mdLines.push("- Test tenant access (`TEST-000`) is permitted only for roles: `admin`, `qa_lead`, `annotator`, `analyst`.");
    mdLines.push("");
    writeFileSync(mdPath, mdLines.join("\n"), "utf8");
    console.log(`-> Seed credentials safely written to: ${mdPath}`);
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Fatal seed error:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
