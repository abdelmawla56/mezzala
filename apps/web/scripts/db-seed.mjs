#!/usr/bin/env node
/**
 * db-seed.mjs
 * Seeds baseline tenants, taxonomy mz-pilot-v0.1 directly from apps/web/data/taxonomy-fields.json,
 * role-spread test accounts, synthetic squad rosters, and AI models.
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
const envFile = process.env.MZ_ENV_FILE || ".env.local";
const envPath = path.resolve(__dirname, `../${envFile}`);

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

{
  const parsedOwner = new URL(process.env.DATABASE_URL_OWNER);
  const dbName = parsedOwner.pathname.replace(/^\//, "");
  if (dbName !== "mezzala_test") {
    console.error(`Refusing to seed non-test database "${dbName}" (DATABASE_URL_OWNER must target mezzala_test)`);
    process.exit(1);
  }
  const localHosts = new Set(["localhost", "127.0.0.1", "::1", "db"]);
  if (!localHosts.has(parsedOwner.hostname) && process.env.ALLOW_NONLOCAL_SEED !== "true") {
    console.error(`Refusing to seed non-local database host: ${parsedOwner.hostname}`);
    process.exit(1);
  }
}

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL_OWNER,
  max: 2,
});

const ADVISORY_LOCK = 7483921;

// Load taxonomy definition directly from apps/web/data/taxonomy-fields.json (Pack §3.2-3.4)
const taxonomyFieldsPath = path.resolve(__dirname, "../data/taxonomy-fields.json");
const taxonomyFieldsData = JSON.parse(readFileSync(taxonomyFieldsPath, "utf8"));

const TENANTS = [
  { id: "GCLUB", name: "Golden Club", name_ar: "النادي الذهبي", is_test: false },
  { id: "TEST-000", name: "Test Tenant", name_ar: "نادي الاختبار", is_test: true },
];

const TERM_METADATA = {
  pass: {
    label_en: "Pass",
    label_ar: "تمريرة", // NEEDS-NATIVE-REVIEW
    def_en: "A deliberate kick, header or throw meant for a teammate",
    def_ar: "ركلة أو ضربة رأس أو رمية متعمدة لزميل", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 48 & §6.2, p. 92",
  },
  shot: {
    label_en: "Shot",
    label_ar: "تسديدة", // NEEDS-NATIVE-REVIEW
    def_en: "An attempt to score with a legal body part",
    def_ar: "محاولة لتسجيل هدف بجزء مسموح به من الجسم", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 48 & §6.2, p. 92",
  },
  own_goal: {
    label_en: "Own Goal",
    label_ar: "هدف في مرماه", // NEEDS-NATIVE-REVIEW
    def_en: "The ball goes into a team's own net off one of its players",
    def_ar: "دخول الكرة شباك الفريق عن طريق أحد لاعبيه", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 48",
  },
  carry: {
    label_en: "Carry",
    label_ar: "حمل الكرة", // NEEDS-NATIVE-REVIEW
    def_en: "Controlled movement with the ball at the feet",
    def_ar: "التحرك بالكرة تحت السيطرة عند القدمين", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49",
  },
  take_on: {
    label_en: "Take-on",
    label_ar: "مراوغة / مواجهة فردية", // NEEDS-NATIVE-REVIEW
    def_en: "A player attempts to dribble past an opponent",
    def_ar: "محاولة تجاوز لاعب منافس بالكرة", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49",
  },
  tackle: {
    label_en: "Tackle",
    label_ar: "افتكاك أرضي", // NEEDS-NATIVE-REVIEW
    def_en: "A challenge on the ground to take the ball from an opponent",
    def_ar: "تدخل أرضي لافتكاك الكرة من المنافس", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49 & §6.2, p. 92",
  },
  interception: {
    label_en: "Interception",
    label_ar: "اعتراض الكرة", // NEEDS-NATIVE-REVIEW
    def_en: "Cutting out an opponent pass or intended ball",
    def_ar: "قطع تمريرة أو كرة مرسلة من المنافس", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49 & §6.2, p. 92",
  },
  block: {
    label_en: "Block",
    label_ar: "صد الكرة", // NEEDS-NATIVE-REVIEW
    def_en: "Preventing a pass, cross or shot from traveling by getting in its path",
    def_ar: "منع مسار تمريرة أو عرضية أو تسديدة بالاعتراض المباشر", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49",
  },
  clearance: {
    label_en: "Clearance",
    label_ar: "تشتيت الكرة", // NEEDS-NATIVE-REVIEW
    def_en: "Kicking or heading the ball away from goal or danger area",
    def_ar: "إبعاد الكرة بالقدم أو الرأس بعيداً عن منطقة الخطر", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49 & §6.2, p. 92",
  },
  recovery: {
    label_en: "Recovery",
    label_ar: "استعادة الكرة", // NEEDS-NATIVE-REVIEW
    def_en: "Collecting a loose ball when neither team has clear control",
    def_ar: "الاستحواذ على كرة تائهة دون سيطرة مسبقة", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49",
  },
  aerial_duel: {
    label_en: "Aerial Duel",
    label_ar: "صراع هوائي", // NEEDS-NATIVE-REVIEW
    def_en: "Two players contest a ball in the air",
    def_ar: "تنافس لاعبين على كرة هوائية", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 49 & §6.2, p. 92",
  },
  foul: {
    label_en: "Foul",
    label_ar: "مخالفة", // NEEDS-NATIVE-REVIEW
    def_en: "A foul as given by the referee",
    def_ar: "خطأ محتسب من قبل الحكم", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 50 & §6.2, p. 92",
  },
  gk_action: {
    label_en: "Goalkeeper Action",
    label_ar: "حركة حارس المرمى", // NEEDS-NATIVE-REVIEW
    def_en: "A goalkeeper's handling or sweeping action",
    def_ar: "تدخل أو تصدي من حارس المرمى", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 50 & §6.2, p. 92",
  },
  miscontrol: {
    label_en: "Miscontrol",
    label_ar: "فقدان السيطرة", // NEEDS-NATIVE-REVIEW
    def_en: "A player in control loses the ball through their own touch",
    def_ar: "فقدان السيطرة على الكرة بلمسة غير دقيقة", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.2, p. 50",
  },
  pressure: {
    label_en: "Pressure",
    label_ar: "ضغط فردي", // NEEDS-NATIVE-REVIEW
    def_en: "One player closing down an opponent receiving or carrying the ball",
    def_ar: "محاصرة لاعب منافس مستحوذ على الكرة", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.3, p. 50",
  },
  team_press: {
    label_en: "Team Press",
    label_ar: "ضغط جماعي", // NEEDS-NATIVE-REVIEW
    def_en: "A team-level coordinated press",
    def_ar: "ضغط جماعي منظم من عدة لاعبين", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.3, p. 50–51",
  },
  phase: {
    label_en: "Phase",
    label_ar: "مرحلة تكتيكية", // NEEDS-NATIVE-REVIEW
    def_en: "The team-of-interest's tactical phase from the 13-phase list",
    def_ar: "المرحلة التكتيكية للفريق من قائمة الـ 13 مرحلة", // NEEDS-NATIVE-REVIEW
    pack_ref: "Pack §3.3, p. 51",
  },
};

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
  let accounts = [];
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

    console.log("-> 2. Seeding taxonomy mz-pilot-v0.1 directly from taxonomy-fields.json...");
    let taxRes = await client.query(
      `INSERT INTO taxonomy_version (version, status)
       VALUES ('mz-pilot-v0.1', 'draft')
       ON CONFLICT (version) DO NOTHING
       RETURNING id`
    );
    if (taxRes.rows.length === 0) {
      taxRes = await client.query(`SELECT id FROM taxonomy_version WHERE version = 'mz-pilot-v0.1'`);
    }
    const taxVerId = taxRes.rows[0].id;

    console.log("   Seeding taxonomy terms (Pack §3.2 & §3.3 from apps/web/data/taxonomy-fields.json):");
    let sortOrder = 1;
    const termEntries = Object.entries(taxonomyFieldsData.terms);

    for (const [code, spec] of termEntries) {
      const meta = TERM_METADATA[code] || {
        label_en: code,
        label_ar: code,
        def_en: code,
        def_ar: code,
        pack_ref: "Pack §3.2-3.3",
      };

      const { kind, ...fields } = spec;

      await client.query(
        `INSERT INTO taxonomy_term (taxonomy_version_id, code, kind, fields, label_en, label_ar, def_en, def_ar, sort_order)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (taxonomy_version_id, code) DO NOTHING`,
        [taxVerId, code, kind, JSON.stringify(fields), meta.label_en, meta.label_ar, meta.def_en, meta.def_ar, sortOrder++]
      );
      console.log(`   [${kind.toUpperCase()}] code: "${code}" (loc: ${fields.location ?? "none"}, req: ${fields.required?.length ?? 0}, opt: ${fields.optional?.length ?? 0}) — ${meta.pack_ref}`);
    }
    console.log(`   Total taxonomy terms seeded: ${termEntries.length}`);

    console.log("-> 3. Seeding role-spread users (bcrypt cost factor 10, users has NO club_id)...");
    const passwordHash = await bcrypt.hash(DEFAULT_PASSWORD, 10);

    for (const u of SEED_USERS) {
      const normEmail = u.email.toLowerCase().trim();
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
        [normEmail, u.name, u.name_ar, u.role, u.shirt, passwordHash]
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
           SELECT $1, $2, $3, $4, $5, $6
            WHERE NOT EXISTS (SELECT 1 FROM squad_member WHERE club_id = $1 AND code = $2)`,
          [t.id, code, name, name_ar, shirt, pos]
        );
      }
    }
    console.log("   Synthetic squad members seeded (20 per tenant, clearly synthetic).");

    console.log("-> 5. Seeding AI models (test_replay adapter)...");
    for (const t of TENANTS) {
      await client.query(
        `INSERT INTO ai_model (club_id, name, adapter, supported_terms)
         SELECT $1, 'test_replay', 'test_replay', ARRAY['pass','shot']
          WHERE NOT EXISTS (SELECT 1 FROM ai_model WHERE club_id = $1 AND name = 'test_replay')`,
        [t.id]
      );
    }

    await client.query("COMMIT");
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch (rbErr) {
      console.error("Rollback error:", rbErr);
    }
    console.error("Fatal seed error:", err);
    process.exit(1);
  } finally {
    client.release();
    await pool.end();
  }

  // Write seed-accounts.local.md after DB commit succeeds
  const mdPath = path.resolve(__dirname, "../../../seed-accounts.local.md");
  const mdLines = [
    "# Seed Accounts (LOCAL DEV — DO NOT COMMIT)",
    "",
    "> Generated by scripts/db-seed.mjs. Git-ignored. Password authenticated via bcrypt (cost factor 10).",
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
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
