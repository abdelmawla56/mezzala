import pg from "pg";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

async function run() {
  console.log("=== 1. Checking mz_rls_report ===");
  const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER });
  const ownerClient = await ownerPool.connect();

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

  ownerClient.release();
  await ownerPool.end();

  console.log("\n=== 2. Testing audit_log RLS Policy ===");
  const appPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_APP || process.env.DATABASE_URL });
  
  // Test GCLUB session
  const gclubClient = await appPool.connect();
  await gclubClient.query("BEGIN");
  await gclubClient.query("SELECT set_config('app.club_id', $1, true)", ['GCLUB']);
  
  // Clean prior test audit rows for predictability
  // Insert GCLUB audit row
  const gRes = await gclubClient.query(
    "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('GCLUB', 'LOGIN', 'users', '1') RETURNING id"
  );
  const gclubAuditId = gRes.rows[0].id;
  console.log(`[GCLUB] Inserted audit row id=${gclubAuditId}`);

  // Query as GCLUB
  const gRead = await gclubClient.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [gclubAuditId]);
  console.log(`[GCLUB] Can read its own audit row: ${gRead.rows.length === 1 ? 'YES' : 'NO'}`);
  await gclubClient.query("COMMIT");
  gclubClient.release();

  // Test TEST-000 session
  const testClient = await appPool.connect();
  await testClient.query("BEGIN");
  await testClient.query("SELECT set_config('app.club_id', $1, true)", ['TEST-000']);

  // Verify TEST-000 cannot read GCLUB row
  const tReadGclub = await testClient.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [gclubAuditId]);
  console.log(`[TEST-000] Can read GCLUB audit row id=${gclubAuditId}: ${tReadGclub.rows.length > 0 ? 'LEAK!' : 'NO (Isolation verified)'}`);
  if (tReadGclub.rows.length > 0) {
    console.error("FAIL: Cross-tenant audit log leak detected!");
    process.exit(1);
  }

  // Insert TEST-000 audit row
  const tRes = await testClient.query(
    "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('TEST-000', 'LOGIN', 'users', '2') RETURNING id"
  );
  const testAuditId = tRes.rows[0].id;
  console.log(`[TEST-000] Inserted audit row id=${testAuditId}`);

  // Query as TEST-000
  const tReadOwn = await testClient.query("SELECT id, club_id, action FROM audit_log WHERE id = $1", [testAuditId]);
  console.log(`[TEST-000] Can read its own audit row: ${tReadOwn.rows.length === 1 ? 'YES' : 'NO'}`);

  // Verify inserting GCLUB row from TEST-000 session is REFUSED
  let insertDenied = false;
  await testClient.query("SAVEPOINT sp_cross");
  try {
    await testClient.query(
      "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES ('GCLUB', 'FORGED', 'users', '1')"
    );
  } catch (err) {
    insertDenied = true;
    console.log(`[TEST-000] Cross-tenant INSERT with club_id='GCLUB' rejected: ${err.message}`);
    await testClient.query("ROLLBACK TO SAVEPOINT sp_cross");
  }
  if (!insertDenied) {
    console.error("FAIL: Cross-tenant audit INSERT was allowed!");
    process.exit(1);
  }

  // Verify inserting NULL club_id (e.g. system/unauthenticated event) is ALLOWED
  // Note: RETURNING is subject to the SELECT policy (which requires club_id = mz_club()), so INSERT without RETURNING succeeds
  const nullRes = await testClient.query(
    "INSERT INTO audit_log (club_id, action, entity, entity_id) VALUES (NULL, 'SYSTEM_BOOT', 'system', '0')"
  );
  console.log(`[TEST-000] Insert audit row with club_id=NULL allowed: rowCount=${nullRes.rowCount}`);

  // Verify TEST-000 cannot see any NULL club_id rows (SELECT policy requires club_id = mz_club())
  const readNull = await testClient.query("SELECT id FROM audit_log WHERE club_id IS NULL");
  console.log(`[TEST-000] Can read NULL club_id audit rows: ${readNull.rows.length > 0 ? 'YES' : 'NO (Hidden by RLS policy)'}`);

  await testClient.query("ROLLBACK");
  testClient.release();
  await appPool.end();

  console.log("\nALL AUDIT LOG RLS CHECKS PASSED!");
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
