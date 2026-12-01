// apps/web/tests/views-rls.test.ts
/**
 * Round 0: Prove that v_annotation_current (and all public views) run with
 * security_invoker = true so mz_app under withTenant('GCLUB') never sees TEST-000 rows.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";

describe("Round 0: Views security_invoker & tenant isolation", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const created: Array<{ club: string; matchId: number; passId: number; annId: number }> = [];

  beforeAll(async () => {
    const u = (await ownerPool.query("SELECT id FROM users LIMIT 1")).rows[0].id;
    for (const club of ["GCLUB", "TEST-000"]) {
      const m = await ownerPool.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ($1, $2, '2026-11-29', 'ViewRLS') RETURNING id`,
        [club, `VIEW_RLS_${club}_${Date.now()}`]
      );
      const p = await ownerPool.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, status)
         VALUES ($1, $2, $3, 'primary', 'open') RETURNING id`,
        [club, m.rows[0].id, u]
      );
      const a = await ownerPool.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ($1, $2, $3, 'event', 'human', $4, $5) RETURNING id`,
        [club, m.rows[0].id, p.rows[0].id, `VIEW_RLS_${club}_${Date.now()}`, u]
      );
      await ownerPool.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, term_code, side, video_ms, state, qualifiers, participants, created_by)
         VALUES ($1, $2, 1, 'pass', 'own', 1000, 'active', '{}', '{}', $3)`,
        [club, a.rows[0].id, u]
      );
      created.push({ club, matchId: m.rows[0].id, passId: p.rows[0].id, annId: a.rows[0].id });
    }
  });

  afterAll(async () => {
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      for (const x of created) {
        await ownerPool.query("DELETE FROM annotation_revision WHERE annotation_id = $1", [x.annId]);
        await ownerPool.query("DELETE FROM annotation WHERE id = $1", [x.annId]);
        await ownerPool.query("DELETE FROM tagging_pass WHERE id = $1", [x.passId]);
        await ownerPool.query("DELETE FROM tg_match WHERE id = $1", [x.matchId]);
      }
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("v_annotation_current returns ONLY GCLUB rows for mz_app under withTenant('GCLUB')", async () => {
    const gclubAnnId = created.find((x) => x.club === "GCLUB")!.annId;
    const rows = await withTenant(pool, "GCLUB", async (c) => {
      const r = await c.query(
        `SELECT annotation_id, match_id, term_code FROM v_annotation_current WHERE annotation_id = ANY($1::int[]) ORDER BY annotation_id`,
        [created.map((x) => x.annId)]
      );
      return r.rows;
    });
    console.log("v_annotation_current rows for GCLUB:", JSON.stringify(rows));
    expect(rows.length).toBe(1);
    expect(Number(rows[0].annotation_id)).toBe(gclubAnnId);
  });

  it("every public view has security_invoker=true", async () => {
    const res = await ownerPool.query(
      `SELECT c.relname
         FROM pg_class c
         JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'v'
          AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)`
    );
    expect(res.rows.map((r) => r.relname)).toEqual([]);
  });
});
