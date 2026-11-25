// apps/web/tests/lockout.test.ts
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import pool from "../lib/db.ts";
import { checkLockout, recordFailedAttempt, resetFailedAttempts, MAX_FAILED_ATTEMPTS } from "../lib/auth.ts";

describe("Database-Backed Login Lockout (Pack Risk T8)", () => {
  const testEmail = "lockout_unit_test@mezzala.test";

  beforeAll(async () => {
    await pool.query("DELETE FROM login_lockout WHERE email = $1", [testEmail]);
  });

  afterAll(async () => {
    await pool.query("DELETE FROM login_lockout WHERE email = $1", [testEmail]);
  });

  it("new / unrecorded email is not locked out", async () => {
    const status = await checkLockout(testEmail);
    expect(status.locked).toBe(false);
    expect(status.remainingMs).toBeUndefined();
  });

  it("increments failed attempts up to threshold without locking", async () => {
    for (let i = 1; i < MAX_FAILED_ATTEMPTS; i++) {
      const res = await recordFailedAttempt(testEmail);
      expect(res.attempts).toBe(i);
      expect(res.locked).toBe(false);

      const status = await checkLockout(testEmail);
      expect(status.locked).toBe(false);
    }
  });

  it("locks account on reaching MAX_FAILED_ATTEMPTS (5th failure)", async () => {
    const res = await recordFailedAttempt(testEmail);
    expect(res.attempts).toBe(5);
    expect(res.locked).toBe(true);

    const status = await checkLockout(testEmail);
    expect(status.locked).toBe(true);
    expect(status.remainingMs).toBeGreaterThan(0);
  });

  it("persists lockout in login_lockout table across separate queries", async () => {
    const dbRow = await pool.query(
      "SELECT email, failed_attempts, locked_until FROM login_lockout WHERE email = $1",
      [testEmail]
    );
    expect(dbRow.rows.length).toBe(1);
    expect(dbRow.rows[0].email).toBe(testEmail);
    expect(dbRow.rows[0].failed_attempts).toBe(5);
    expect(new Date(dbRow.rows[0].locked_until).getTime()).toBeGreaterThan(Date.now());
  });

  it("resets failed attempts and unlocks account on resetFailedAttempts", async () => {
    await resetFailedAttempts(testEmail);

    const status = await checkLockout(testEmail);
    expect(status.locked).toBe(false);

    const dbRow = await pool.query(
      "SELECT failed_attempts, locked_until FROM login_lockout WHERE email = $1",
      [testEmail]
    );
    expect(dbRow.rows[0].failed_attempts).toBe(0);
    expect(dbRow.rows[0].locked_until).toBeNull();
  });
});
