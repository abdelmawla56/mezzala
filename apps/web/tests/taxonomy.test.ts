// apps/web/tests/taxonomy.test.ts
import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const envPath = path.resolve(__dirname, "../.env.local");
if (existsSync(envPath)) {
  const lines = readFileSync(envPath, "utf8").split("\n");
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

const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL_OWNER,
  max: 2,
});

describe("Taxonomy Specification Compliance (Pack §3.2-3.4)", () => {
  const jsonPath = path.resolve(__dirname, "../data/taxonomy-fields.json");
  const taxonomyJson = JSON.parse(readFileSync(jsonPath, "utf8"));

  it("database taxonomy_term fields must match taxonomy-fields.json exactly", async () => {
    const res = await pool.query(
      `SELECT code, kind, fields
         FROM taxonomy_term
        WHERE taxonomy_version_id = (SELECT id FROM taxonomy_version WHERE version = 'mz-pilot-v0.1')
        ORDER BY code`
    );

    const dbTerms = res.rows;
    const expectedCodes = Object.keys(taxonomyJson.terms).sort();
    const actualCodes = dbTerms.map((t) => t.code).sort();

    // 1. Exactly 17 terms, no missing and no invented terms
    expect(actualCodes).toEqual(expectedCodes);
    expect(actualCodes.length).toBe(17);

    // 2. Validate every term's fields against the JSON specification
    for (const row of dbTerms) {
      const expected = taxonomyJson.terms[row.code];
      expect(expected, `Unknown term in DB: ${row.code}`).toBeDefined();

      // Check kind
      expect(row.kind).toBe(expected.kind);

      const dbFields = typeof row.fields === "string" ? JSON.parse(row.fields) : row.fields;

      // Location must match exactly
      expect(dbFields.location).toBe(expected.location);

      // Required fields must match exactly
      expect(dbFields.required).toEqual(expected.required);

      // Optional fields must match exactly
      expect(dbFields.optional).toEqual(expected.optional);

      // Rules must match
      expect(dbFields.rules || []).toEqual(expected.rules || []);
    }
  });

  it("verifies canonical 17 term codes (14 event terms + 3 interval terms)", () => {
    const terms = taxonomyJson.terms;
    const events = Object.entries(terms).filter(([_, s]: any) => s.kind === "event");
    const intervals = Object.entries(terms).filter(([_, s]: any) => s.kind === "interval");

    expect(events.length).toBe(14);
    expect(intervals.length).toBe(3);

    // Explicit check for canonical codes requested by pack
    expect(terms["gk_action"]).toBeDefined();
    expect(terms["save"]).toBeUndefined();

    expect(terms["pressure"]).toBeDefined();
    expect(terms["team_press"]).toBeDefined();
    expect(terms["phase"]).toBeDefined();

    expect(terms["possession"]).toBeUndefined();
    expect(terms["out_of_play"]).toBeUndefined();
    expect(terms["stoppage"]).toBeUndefined();
  });
});
