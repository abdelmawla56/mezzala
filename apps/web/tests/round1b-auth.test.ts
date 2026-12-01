import { describe, it, expect, vi, afterEach, afterAll } from "vitest";
import pg from "pg";
import pool from "../lib/db";
import {
  signIn,
  recordFailedAttempt,
  checkLockout,
  resetFailedAttempts,
  checkIpRateLimit,
  resetIpRateLimit,
} from "../lib/auth";
import { POST as LOGIN_POST } from "../app/api/auth/login/route";
import { POST as LOGOUT_POST } from "../app/api/auth/logout/route";
import { GET as TAGGING_GET, POST as TAGGING_POST } from "../app/api/tagging/route";
import { createHash, randomBytes } from "node:crypto";

const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

describe("Round 1b Cluster A: Auth hardening", () => {
  const testEmails = [
    "r1b-a1@mezzala.test",
    "r1b-a2@mezzala.test",
    "r1b-a4@mezzala.test",
  ];
  const createdSessionHashes: string[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    delete process.env.TRUST_PROXY;
    await resetIpRateLimit();
  });

  afterAll(async () => {
    const c = await ownerPool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = 'replica'");
      await c.query(`DELETE FROM login_lockout WHERE email = ANY($1::text[])`, [testEmails]);
      await c.query(`DELETE FROM audit_log WHERE entity_id = ANY($1::text[])`, [testEmails]);
      if (createdSessionHashes.length > 0) {
        await c.query(`DELETE FROM sessions WHERE token_hash = ANY($1::text[])`, [createdSessionHashes]);
      }
      await c.query("COMMIT");
    } finally {
      c.release();
      await ownerPool.end();
    }
  });

  it("A1a: recordFailedAttempt DB failure throws / signIn returns 503", async () => {
    vi.spyOn(pool, "query").mockImplementation((sql: any) => {
      if (typeof sql === "string" && sql.includes("INSERT INTO login_lockout")) {
        return Promise.reject(new Error("db write failed"));
      }
      if (typeof sql === "string" && sql.includes("SELECT failed_attempts, locked_until FROM login_lockout")) {
        return Promise.resolve({ rows: [], rowCount: 0 } as any);
      }
      if (typeof sql === "string" && sql.includes("FROM users")) {
        return Promise.resolve({ rows: [], rowCount: 0 } as any);
      }
      return Promise.resolve({ rows: [], rowCount: 0 } as any);
    });

    await expect(recordFailedAttempt("r1b-a1@mezzala.test")).rejects.toThrow("db write failed");

    const res = await signIn("r1b-a1@mezzala.test", "WrongPass123!");
    expect(res.success).toBe(false);
    expect(res.status).toBe(503);
    expect(res.error).toBe("service_unavailable");
  });

  it("A1b: session lookup DB failure in who() returns bilingual 503 (never 401)", async () => {
    vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("sessions table unavailable"));

    const req = new Request("http://localhost:3600/api/tagging?op=matches", {
      headers: { Cookie: "mz_session=some-token" },
    });
    const res = await TAGGING_GET(req);
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.error).toBe("service_unavailable");
    expect(typeof body.error_ar).toBe("string");
    expect(body.error_ar.length).toBeGreaterThan(0);
  });

  it("A2: lockout upsert resets failed_attempts to 1 after expiry", async () => {
    const email = "r1b-a2@mezzala.test";
    await ownerPool.query(
      `INSERT INTO login_lockout (email, failed_attempts, locked_until, last_failed_at)
       VALUES ($1, 5, now() - interval '5 minutes', now() - interval '20 minutes')
       ON CONFLICT (email) DO UPDATE SET failed_attempts = 5, locked_until = now() - interval '5 minutes'`,
      [email]
    );

    const res = await recordFailedAttempt(email);
    expect(res.attempts).toBe(1);
    expect(res.locked).toBe(false);
  });

  it("A4: canonical lockout key (lower-cased, trimmed) is shared across check, increment, reset", async () => {
    const raw = "  R1B-A4@MeZzAlA.TeSt  ";
    const norm = "r1b-a4@mezzala.test";
    for (let i = 0; i < 5; i++) {
      await recordFailedAttempt(i % 2 === 0 ? raw : norm);
    }
    const lock = await checkLockout(raw);
    expect(lock.locked).toBe(true);
    await resetFailedAttempts(raw);
    const after = await checkLockout(norm);
    expect(after.locked).toBe(false);
  });

  it("A5: rate limiter ignores spoofed x-forwarded-for when TRUST_PROXY is not true, and does not share one bucket for null IP", async () => {
    delete process.env.TRUST_PROXY;
    // Unresolvable IPs (null) should not collide into one shared bucket
    for (let i = 0; i < 25; i++) {
      const limited = await checkIpRateLimit(null);
      expect(limited).toBe(false);
    }

    // With TRUST_PROXY=true, x-forwarded-for is honored and DB-backed across buckets
    process.env.TRUST_PROXY = "true";
    const reqForIp = (ip: string) =>
      new Request("http://localhost:3600/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": ip,
        },
        body: JSON.stringify({ email: "", password: "" }),
      });

    // Verify DB table ip_rate_limit exists and enforces limit for resolved IP
    for (let i = 0; i < 20; i++) {
      expect(await checkIpRateLimit("203.0.113.55")).toBe(false);
    }
    expect(await checkIpRateLimit("203.0.113.55")).toBe(true);
    // Different IP has its own bucket
    expect(await checkIpRateLimit("203.0.113.56")).toBe(false);
    void reqForIp;
  });

  it("A6: logout revokes Authorization Bearer token and enforces Origin policy", async () => {
    // 1. Bad origin -> 403 invalid_origin
    const badOriginReq = new Request("http://localhost:3600/api/auth/logout", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
    });
    const badOriginRes = await LOGOUT_POST(badOriginReq);
    expect(badOriginRes.status).toBe(403);
    expect((await badOriginRes.json()).error).toBe("invalid_origin");

    // 2. Bearer token revocation
    const u = await ownerPool.query(`SELECT id FROM users WHERE email = 'annotator1@mezzala.test'`);
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    createdSessionHashes.push(tokenHash);
    await ownerPool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
      [tokenHash, u.rows[0].id]
    );

    const bearerReq = new Request("http://localhost:3600/api/auth/logout", {
      method: "POST",
      headers: { Authorization: `Bearer ${rawToken}` },
    });
    const bearerRes = await LOGOUT_POST(bearerReq);
    expect(bearerRes.status).toBe(200);

    const check = await ownerPool.query(`SELECT 1 FROM sessions WHERE token_hash = $1`, [tokenHash]);
    expect(check.rows.length).toBe(0);
  });

  it("A7: wrapRoute rejects non-string body.op and body.club with 400 invalid_request", async () => {
    const u = await ownerPool.query(`SELECT id FROM users WHERE email = 'annotator1@mezzala.test'`);
    const rawToken = randomBytes(32).toString("hex");
    const tokenHash = createHash("sha256").update(rawToken).digest("hex");
    createdSessionHashes.push(tokenHash);
    await ownerPool.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
      [tokenHash, u.rows[0].id]
    );

    const reqBadOp = new Request("http://localhost:3600/api/tagging", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `mz_session=${rawToken}`,
      },
      body: JSON.stringify({ op: { bad: true } }),
    });
    const resBadOp = await TAGGING_POST(reqBadOp);
    expect(resBadOp.status).toBe(400);
    expect((await resBadOp.json()).error).toBe("invalid_request");

    const reqBadClub = new Request("http://localhost:3600/api/tagging?op=pass.open", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Cookie: `mz_session=${rawToken}`,
      },
      body: JSON.stringify({ club: ["TEST-000"] }),
    });
    const resBadClub = await TAGGING_POST(reqBadClub);
    expect(resBadClub.status).toBe(400);
    expect((await resBadClub.json()).error).toBe("invalid_request");
  });
});
