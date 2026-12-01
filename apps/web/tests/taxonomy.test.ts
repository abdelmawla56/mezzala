// apps/web/tests/taxonomy.test.ts
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";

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
      const { kind: _kind, ...expectedFields } = expected;
      expect(dbFields).toEqual(expectedFields);
    }
  });

  it("verifies canonical 17 term codes (14 event terms + 3 interval terms)", () => {
    const terms = taxonomyJson.terms;
    const eventCodes = Object.entries(terms)
      .filter(([_, s]: any) => s.kind === "event")
      .map(([c]) => c)
      .sort();
    const intervalCodes = Object.entries(terms)
      .filter(([_, s]: any) => s.kind === "interval")
      .map(([c]) => c)
      .sort();

    expect(eventCodes).toEqual([
      "aerial_duel",
      "block",
      "carry",
      "clearance",
      "foul",
      "gk_action",
      "interception",
      "miscontrol",
      "own_goal",
      "pass",
      "recovery",
      "shot",
      "tackle",
      "take_on",
    ]);
    expect(intervalCodes).toEqual(["phase", "pressure", "team_press"]);
  });
});
