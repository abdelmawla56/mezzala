// apps/web/tests/round1-auth-invite.test.ts
/**
 * Round 1a: Failing-first tests for Auth & Invite security findings.
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { checkLockout, resetIpRateLimit } from "../lib/auth.ts";
import { POST as LOGIN_POST } from "../app/api/auth/login/route.ts";
import { POST as LOGOUT_POST } from "../app/api/auth/logout/route.ts";
import { POST as TAGGING_POST } from "../app/api/tagging/route.ts";

describe("Round 1a: Auth & Invite Security Findings", () => {
  const ownerPool = new pg.Pool({
    connectionString: process.env.DATABASE_URL_OWNER || process.env.DATABASE_URL,
  });
  const tokens: Record<string, string> = {};
  const createdSessionHashes: string[] = [];

  beforeAll(async () => {
    for (const [role, email] of [
      ["qa_lead", "qalead@mezzala.test"],
      ["admin", "admin@mezzala.test"],
    ] as const) {
      const u = (await pool.query("SELECT id FROM users WHERE email = $1", [email])).rows[0];
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      createdSessionHashes.push(hash);
      await pool.query(
        "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')",
        [hash, u.id]
      );
      tokens[role] = raw;
    }
  });

  afterAll(async () => {
    try {
      await ownerPool.query("SET session_replication_role = replica;");
      await ownerPool.query("DELETE FROM sessions WHERE token_hash = ANY($1::text[])", [createdSessionHashes]);
      await ownerPool.query("DELETE FROM tg_invite WHERE email LIKE 'r1_invite_%'");
      await ownerPool.query("DELETE FROM login_lockout WHERE email LIKE 'ip_rl_%' OR email IN ('qalead@mezzala.test', 'admin@mezzala.test')");
      await ownerPool.query("DELETE FROM audit_log WHERE action IN ('LOGIN', 'LOGIN_FAILED', 'INVITE_CREATE')");
      await ownerPool.query("SET session_replication_role = DEFAULT;");
    } finally {
      await ownerPool.end();
    }
  });

  it("1. checkLockout fails CLOSED (throws / 503) on DB query error instead of returning unlocked", async () => {
    const spy = vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("db down"));
    try {
      await expect(checkLockout("qalead@mezzala.test")).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }

    const spy2 = vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("db down"));
    try {
      const req = new Request("http://localhost:3600/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.51" },
        body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
      });
      const res = await LOGIN_POST(req);
      expect(res.status).toBe(503);
    } finally {
      spy2.mockRestore();
    }
  });

  it("2. Content-Type compares exact media type: accepts application/json; charset=utf-8, refuses application/jsonp", async () => {
    const badReq = new Request("http://localhost:3600/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/jsonp", "x-forwarded-for": "10.0.0.52" },
      body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
    });
    const badRes = await LOGIN_POST(badReq);
    expect(badRes.status).toBe(415);

    const okReq = new Request("http://localhost:3600/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8", "x-forwarded-for": "10.0.0.53" },
      body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
    });
    const okRes = await LOGIN_POST(okReq);
    expect(okRes.status).toBe(200);
    // Clean up created session
    const cookie = okRes.headers.get("set-cookie") || "";
    const tok = cookie.match(/mz_session=([^;]+)/)?.[1];
    if (tok) createdSessionHashes.push(createHash("sha256").update(tok).digest("hex"));
  });

  it("3. Origin check compares normalized scheme+host+port and rejects scheme mismatch even if Host matches", async () => {
    const prev = process.env.WEB_ORIGIN;
    process.env.WEB_ORIGIN = "http://localhost:3600";
    try {
      const mismatchReq = new Request("http://localhost:3600/api/auth/login", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://localhost:3600",
          Host: "localhost:3600",
          "x-forwarded-for": "10.0.0.54",
        },
        body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
      });
      const res = await LOGIN_POST(mismatchReq);
      expect(res.status).toBe(403);
    } finally {
      if (prev === undefined) delete process.env.WEB_ORIGIN;
      else process.env.WEB_ORIGIN = prev;
    }
  });

  it("4. Login body validated by runtime schema (rejects non-string email/password and null body)", async () => {
    for (const payload of [null, [], { email: 123, password: "x" }, { email: "   ", password: "x" }, { email: "a@b.c", password: { $ne: "" } }]) {
      const req = new Request("http://localhost:3600/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.55" },
        body: JSON.stringify(payload),
      });
      const res = await LOGIN_POST(req);
      expect(res.status).toBe(400);
    }
  });

  it("5. Session cookie gets Secure in production unless ALLOW_INSECURE_COOKIE=true", async () => {
    const prevEnv = process.env.NODE_ENV;
    const prevOverride = process.env.ALLOW_INSECURE_COOKIE;
    try {
      (process.env as any).NODE_ENV = "production";
      delete process.env.ALLOW_INSECURE_COOKIE;
      const req = new Request("http://localhost:3600/api/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-forwarded-for": "10.0.0.56" },
        body: JSON.stringify({ email: "qalead@mezzala.test", password: "Password123!" }),
      });
      const res = await LOGIN_POST(req);
      expect(res.status).toBe(200);
      const setCookie = res.headers.get("set-cookie") || "";
      expect(setCookie).toContain("Secure");
      const tok = setCookie.match(/mz_session=([^;]+)/)?.[1];
      if (tok) createdSessionHashes.push(createHash("sha256").update(tok).digest("hex"));
    } finally {
      (process.env as any).NODE_ENV = prevEnv;
      if (prevOverride === undefined) delete process.env.ALLOW_INSECURE_COOKIE;
      else process.env.ALLOW_INSECURE_COOKIE = prevOverride;
    }
  });

  it("6. Logout returns retryable 503 and does NOT clear cookie if session revocation fails", async () => {
    const spy = vi.spyOn(pool, "query").mockRejectedValueOnce(new Error("db down"));
    try {
      const req = new Request("http://localhost:3600/api/auth/logout", {
        method: "POST",
        headers: { Cookie: `mz_session=${tokens.qa_lead}` },
      });
      const res = await LOGOUT_POST(req);
      expect(res.status).toBe(503);
      expect(res.headers.get("set-cookie")).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("7. Pre-auth IP rate limit triggers 429 before password check", async () => {
    const prevTrustProxy = process.env.TRUST_PROXY;
    process.env.TRUST_PROXY = "true";
    try {
      if (typeof resetIpRateLimit === "function") await resetIpRateLimit();
      const testIp = "198.51.100.77";
      let saw429 = false;
      for (let i = 0; i < 25; i++) {
        const req = new Request("http://localhost:3600/api/auth/login", {
          method: "POST",
          headers: { "Content-Type": "application/json", "x-forwarded-for": testIp },
          body: JSON.stringify({ email: `ip_rl_${i}@mezzala.test`, password: "wrong" }),
        });
        const res = await LOGIN_POST(req);
        if (res.status === 429) {
          saw429 = true;
          break;
        }
      }
      expect(saw429).toBe(true);
      if (typeof resetIpRateLimit === "function") await resetIpRateLimit();
    } finally {
      if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
      else process.env.TRUST_PROXY = prevTrustProxy;
    }
  });

  it("8. Invite role delegation: qa_lead cannot invite admin or qa_lead (403); admin can", async () => {
    const qaInviteAdmin = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ email: "r1_invite_admin@mezzala.test", role: "admin" }),
      })
    );
    expect(qaInviteAdmin.status).toBe(403);

    const qaInviteQaLead = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ email: "r1_invite_qalead@mezzala.test", role: "qa_lead" }),
      })
    );
    expect(qaInviteQaLead.status).toBe(403);

    const qaInviteAnnotator = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.qa_lead}` },
        body: JSON.stringify({ email: "r1_invite_ann@mezzala.test", role: "annotator" }),
      })
    );
    expect(qaInviteAnnotator.status).toBe(200);

    const adminInviteQaLead = await TAGGING_POST(
      new Request("http://localhost:3600/api/tagging?op=invite", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: `mz_session=${tokens.admin}` },
        body: JSON.stringify({ email: "r1_invite_qa2@mezzala.test", role: "qa_lead" }),
      })
    );
    expect(adminInviteQaLead.status).toBe(200);
  });
});
