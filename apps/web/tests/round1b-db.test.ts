import { describe, it, expect, afterAll } from "vitest";
import pg from "pg";
import { pool as appPool } from "../lib/db";
import { withTenant } from "../lib/tg/core";
import { signIn } from "../lib/auth";

const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

describe("Round 1b Cluster D: Database hardening", () => {
  const createdMatchIds: number[] = [];
  const unknownEmail = "round1b-unknown-audit@mezzala.test";

  afterAll(async () => {
    const client = await ownerPool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL session_replication_role = 'replica'");
      await client.query(`DELETE FROM audit_log WHERE entity_id = $1`, [unknownEmail]);
      await client.query(`DELETE FROM login_lockout WHERE email = $1`, [unknownEmail]);
      if (createdMatchIds.length > 0) {
        await client.query(`DELETE FROM counting_assignment WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await client.query(`DELETE FROM tagging_pass WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await client.query(`DELETE FROM media_asset WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await client.query(`DELETE FROM rights_record WHERE match_id = ANY($1::int[])`, [createdMatchIds]);
        await client.query(`DELETE FROM tg_match WHERE id = ANY($1::int[])`, [createdMatchIds]);
      }
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    } finally {
      client.release();
      await ownerPool.end();
    }
  });

  it("D1: unknown-email LOGIN_FAILED audit_log row (club_id NULL) is persisted and unreadable by tenants", async () => {
    const res = await signIn(unknownEmail, "WrongPassword123!");
    expect(res.success).toBe(false);
    expect(res.status).toBe(401);

    // Owner sees the persisted row with club_id IS NULL
    const ownerRes = await ownerPool.query(
      `SELECT id, club_id, action, entity_id FROM audit_log WHERE entity_id = $1 AND action = 'LOGIN_FAILED'`,
      [unknownEmail]
    );
    expect(ownerRes.rows.length).toBe(1);
    expect(ownerRes.rows[0].club_id).toBeNull();

    // Neither GCLUB nor TEST-000 via mz_app can read it
    const gclubRows = await withTenant(appPool, "GCLUB", async (c) => {
      const r = await c.query(`SELECT id FROM audit_log WHERE entity_id = $1`, [unknownEmail]);
      return r.rows;
    });
    expect(gclubRows).toHaveLength(0);

    const test000Rows = await withTenant(appPool, "TEST-000", async (c) => {
      const r = await c.query(`SELECT id FROM audit_log WHERE entity_id = $1`, [unknownEmail]);
      return r.rows;
    });
    expect(test000Rows).toHaveLength(0);
  });

  it("D2: composite FKs prevent tagging_pass.media_asset_id and counting_assignment.pass_id from referencing another match or club", async () => {
    const userRes = await ownerPool.query(`SELECT id FROM users WHERE email = 'annotator1@mezzala.test'`);
    const userId = userRes.rows[0].id;

    // Create two matches in GCLUB and one in TEST-000
    const m1 = await ownerPool.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition) VALUES ('GCLUB', 'R1B_D2_M1', '2026-12-01', 'Cup') RETURNING id`
    );
    const m2 = await ownerPool.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition) VALUES ('GCLUB', 'R1B_D2_M2', '2026-12-01', 'Cup') RETURNING id`
    );
    const mTest = await ownerPool.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition) VALUES ('TEST-000', 'R1B_D2_MT', '2026-12-01', 'Cup') RETURNING id`
    );
    const m1Id = m1.rows[0].id;
    const m2Id = m2.rows[0].id;
    const mTestId = mTest.rows[0].id;
    createdMatchIds.push(m1Id, m2Id, mTestId);

    const rr2 = await ownerPool.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status) VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
      [m2Id]
    );
    const assetM2 = await ownerPool.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
       VALUES ('GCLUB', $1, 'original', 'm2.mp4', 'GCLUB/d2/m2.mp4', 100, 'abc', 60000, 'completed', $2) RETURNING id`,
      [m2Id, rr2.rows[0].id]
    );
    const assetM2Id = assetM2.rows[0].id;

    // tagging_pass in m1 referencing media_asset in m2 must fail FK
    await expect(
      ownerPool.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status, media_asset_id)
         VALUES ('GCLUB', $1, $2, 'primary', false, 'open', $3)`,
        [m1Id, userId, assetM2Id]
      )
    ).rejects.toMatchObject({ code: "23503" });

    // Create a valid pass in m2, then try counting_assignment in m1 referencing m2's pass
    const passM2 = await ownerPool.query(
      `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
       VALUES ('GCLUB', $1, $2, 'primary', false, 'submitted') RETURNING id`,
      [m2Id, userId]
    );
    const passM2Id = passM2.rows[0].id;

    await expect(
      ownerPool.query(
        `INSERT INTO counting_assignment (club_id, match_id, pass_id, side, period, term_code, assigned_by)
         VALUES ('GCLUB', $1, $2, 'own', 1, 'pass', $3)`,
        [m1Id, passM2Id, userId]
      )
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("D3: mz_register_rls_exempt is revoked from PUBLIC and mz_app and has a fixed search_path", async () => {
    const fnRes = await ownerPool.query(
      `SELECT proconfig FROM pg_proc WHERE proname = 'mz_register_rls_exempt'`
    );
    expect(fnRes.rows.length).toBe(1);
    expect(fnRes.rows[0].proconfig).toContain("search_path=public, pg_temp");

    await expect(
      withTenant(appPool, "GCLUB", async (c) => {
        await c.query(`SELECT mz_register_rls_exempt('users', 'bypass')`);
      })
    ).rejects.toMatchObject({ code: "42501" });
  });
});
