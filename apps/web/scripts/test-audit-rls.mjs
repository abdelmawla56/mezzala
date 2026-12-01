import "./load-test-env.mjs";
import pg from "pg";

async function run() {
  console.log("=== 1. Checking mz_rls_report ===");
  const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER });
  const ownerClient = await ownerPool.connect();

  try {
    const untenanted = await ownerClient.query("SELECT * FROM mz_rls_report WHERE status = 'UNTENANTED'");
    console.log(`Untenanted tables count: ${untenanted.rows.length}`);
    if (untenanted.rows.length > 0) {
      console.error("FAIL: Found UNTENANTED tables:", untenanted.rows);
      process.exit(1);
    }

    const statusCounts = await ownerClient.query("SELECT status, count(*) FROM mz_rls_report GROUP BY status ORDER BY status");
    console.log("RLS Report Summary:");
    for (const row of statusCounts.rows) {
      console.log(`  ${row.status}: ${row.count} tables`);
    }

    const auditReport = await ownerClient.query("SELECT * FROM mz_rls_report WHERE table_name = 'audit_log'");
    console.log("audit_log row in mz_rls_report:", auditReport.rows[0]);
  } finally {
    ownerClient.release();
    await ownerPool.end();
  }

  console.log("\n=== 2. Testing audit_log RLS Policy ===");
  const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_APP || process.env.DATABASE_URL });
  const client = await appPool.connect();

  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.club_id', $1, true)", ["GCLUB"]);

    const gRes = await client.query(
      "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('GCLUB', 'LOGIN', 'users', '1') RETURNING id"
    );
    const gclubAuditId = gRes.rows[0].id;
    console.log(`[GCLUB] Inserted audit row id=${gclubAuditId}`);

    const gRead = await client.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [gclubAuditId]);
    console.log(`[GCLUB] Can read its own audit row: ${gRead.rows.length === 1 ? "YES" : "NO"}`);
    if (gRead.rows.length !== 1) {
      throw new Error("FAIL: GCLUB could not read its own audit row");
    }

    // Switch tenant context to TEST-000 within the same transaction
    await client.query("SELECT set_config('app.club_id', $1, true)", ["TEST-000"]);

    const tReadGclub = await client.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [gclubAuditId]);
    console.log(`[TEST-000] Can read GCLUB audit row id=${gclubAuditId}: ${tReadGclub.rows.length > 0 ? "LEAK!" : "NO (Isolation verified)"}`);
    if (tReadGclub.rows.length > 0) {
      throw new Error("FAIL: Cross-tenant audit log leak detected!");
    }

    const tRes = await client.query(
      "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('TEST-000', 'LOGIN', 'users', '2') RETURNING id"
    );
    const testAuditId = tRes.rows[0].id;
    console.log(`[TEST-000] Inserted audit row id=${testAuditId}`);

    const tReadOwn = await client.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [testAuditId]);
    console.log(`[TEST-000] Can read its own audit row: ${tReadOwn.rows.length === 1 ? "YES" : "NO"}`);
    if (tReadOwn.rows.length !== 1) {
      throw new Error("FAIL: TEST-000 could not read its own audit row");
    }

    // Verify inserting GCLUB row from TEST-000 session is REFUSED with RLS policy error (42501)
    let insertDenied = false;
    await client.query("SAVEPOINT sp_cross");
    try {
      await client.query(
        "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('GCLUB', 'FORGED', 'users', '1')"
      );
    } catch (err) {
      await client.query("ROLLBACK TO SAVEPOINT sp_cross");
      if (err?.code === "42501") {
        insertDenied = true;
        console.log(`[TEST-000] Cross-tenant INSERT with club_id='GCLUB' rejected: ${err.message}`);
      } else {
        throw err;
      }
    }
    if (!insertDenied) {
      throw new Error("FAIL: Cross-tenant audit INSERT was allowed!");
    }

    // Verify inserting NULL club_id is ALLOWED (rowCount === 1)
    const nullRes = await client.query(
      "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES (NULL, 'SYSTEM_BOOT', 'system', '0')"
    );
    if (nullRes.rowCount !== 1) {
      throw new Error(`FAIL: Expected rowCount=1 for NULL club_id insert, got ${nullRes.rowCount}`);
    }
    console.log(`[TEST-000] Insert audit row with club_id=NULL allowed: rowCount=${nullRes.rowCount}`);

    // Verify TEST-000 cannot see any NULL club_id rows
    const readNull = await client.query("SELECT id FROM audit_log WHERE club_id IS NULL");
    if (readNull.rows.length > 0) {
      throw new Error(`FAIL: TEST-000 could read ${readNull.rows.length} NULL club_id audit rows!`);
    }
    console.log("[TEST-000] Can read NULL club_id audit rows: NO (Hidden by RLS policy)");
  } finally {
    try {
      await client.query("ROLLBACK");
    } catch {}
    client.release();
    await appPool.end();
  }

  console.log("\nALL AUDIT LOG RLS CHECKS PASSED!");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
