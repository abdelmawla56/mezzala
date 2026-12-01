// apps/web/lib/auth.ts
/**
 * Authentication module implementing MEZZALA Developer Pack §5.1 & Risk T8.
 * Password authentication with bcrypt, timing equalization, 32-byte tokens,
 * SHA-256 hash in sessions table, 7-day expiry, lockout, and audit logging.
 */

import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import pool, { ensureRuntimeRoleGuard } from "./db.ts";
import { who, tenantFor, type UserSession, type Role } from "./tg/core.ts";

export { who, tenantFor };

// Bcrypt cost factor: 10 rounds for both real user passwords and dummy hash timing equalization
export const BCRYPT_ROUNDS = 10;
export const DUMMY_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// ---------------------------------------------------------------------------
// IP-based pre-authentication rate limit (Round 1b: DB-backed, TTL-expiring)
// Keyed by resolved client IP. Never puts unresolvable (null) IPs in one bucket.
// Limit: 20 attempts per minute per IP (500 for loopback in non-production).
// ---------------------------------------------------------------------------
export const IP_RATE_LIMIT = 20;
export const IP_RATE_WINDOW_MS = 60_000;

export function canonicalLockoutKey(email: string): string {
  return email.toLowerCase().trim();
}

export async function checkIpRateLimit(ip: string | null): Promise<boolean> {
  if (!ip) {
    // Do not lump clients without a resolvable address into one shared bucket
    return false;
  }
  const limit =
    process.env.NODE_ENV !== "production" && (ip === "127.0.0.1" || ip === "::1")
      ? 500
      : IP_RATE_LIMIT;

  // Opportunistically purge expired buckets
  await pool.query("DELETE FROM ip_rate_limit WHERE reset_at <= now()").catch(() => {});

  const res = await pool.query(
    `INSERT INTO ip_rate_limit (ip, attempts, reset_at)
     VALUES ($1, 1, now() + ($2 * interval '1 ms'))
     ON CONFLICT (ip) DO UPDATE SET
       attempts = CASE
         WHEN ip_rate_limit.reset_at <= now() THEN 1
         ELSE ip_rate_limit.attempts + 1
       END,
       reset_at = CASE
         WHEN ip_rate_limit.reset_at <= now() THEN now() + ($2 * interval '1 ms')
         ELSE ip_rate_limit.reset_at
       END
     RETURNING attempts`,
    [ip, IP_RATE_WINDOW_MS]
  );
  const count = res.rows[0]?.attempts ?? 1;
  return count > limit;
}

/** Reset all IP buckets — for tests only. */
export async function resetIpRateLimit(): Promise<void> {
  await pool.query("DELETE FROM ip_rate_limit");
}

/**
 * Check if an email is locked out due to repeated failed attempts.
 * Stored in database table `login_lockout` so it survives process restarts and multiple instances.
 * FAILS CLOSED: throws on a DB error so the caller returns 503 (never "unlocked").
 */
export async function checkLockout(email: string): Promise<{ locked: boolean; remainingMs?: number }> {
  // No try/catch: DB error propagates to caller so it can return 503.
  const res = await pool.query(
    "SELECT failed_attempts, locked_until FROM login_lockout WHERE email = $1",
    [canonicalLockoutKey(email)]
  );
  if (!res.rows[0]) return { locked: false };
  const row = res.rows[0];
  if (row.locked_until) {
    const lockedUntil = new Date(row.locked_until).getTime();
    const now = Date.now();
    if (now < lockedUntil) {
      return { locked: true, remainingMs: lockedUntil - now };
    }
  }
  return { locked: false };
}

/**
 * Record a failed attempt in `login_lockout`.
 * Atomic upsert: resets counter after prior lock expiry, increments and sets locked_until in one statement.
 * Throws on DB failure so callers fail closed (503).
 */
export async function recordFailedAttempt(email: string): Promise<{ locked: boolean; attempts: number }> {
  const normEmail = canonicalLockoutKey(email);
  const res = await pool.query(
    `INSERT INTO login_lockout (email, failed_attempts, last_failed_at, locked_until)
     VALUES ($1, 1, now(), CASE WHEN 1 >= $2 THEN now() + ($3 * interval '1 ms') ELSE NULL END)
     ON CONFLICT (email) DO UPDATE SET
       failed_attempts = CASE
         WHEN login_lockout.locked_until IS NOT NULL AND login_lockout.locked_until <= now() THEN 1
         ELSE login_lockout.failed_attempts + 1
       END,
       last_failed_at = now(),
       locked_until = CASE
         WHEN login_lockout.locked_until IS NOT NULL AND login_lockout.locked_until <= now()
           THEN CASE WHEN 1 >= $2 THEN now() + ($3 * interval '1 ms') ELSE NULL END
         WHEN login_lockout.failed_attempts + 1 >= $2 THEN now() + ($3 * interval '1 ms')
         ELSE NULL
       END
     RETURNING failed_attempts, locked_until`,
    [normEmail, MAX_FAILED_ATTEMPTS, LOCKOUT_DURATION_MS]
  );
  const attempts = res.rows[0]?.failed_attempts ?? 1;
  const locked = res.rows[0]?.locked_until != null;
  return { locked, attempts };
}

/**
 * Reset failed attempts on successful authentication.
 * Throws on DB failure so callers return 503.
 */
export async function resetFailedAttempts(email: string): Promise<void> {
  await pool.query(
    "UPDATE login_lockout SET failed_attempts = 0, locked_until = NULL WHERE email = $1",
    [canonicalLockoutKey(email)]
  );
}

export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export interface SignInResult {
  success: boolean;
  token?: string;
  user?: UserSession;
  error?: string;
  status?: number;
}

export async function signIn(
  email: string,
  password: string,
  ip: string | null = null
): Promise<SignInResult> {
  if (!email || !password) {
    return { success: false, error: "email_and_password_required", status: 400 };
  }

  const normEmail = canonicalLockoutKey(email);

  try {
    await ensureRuntimeRoleGuard(pool);
  } catch (err: any) {
    console.error("ensureRuntimeRoleGuard error in signIn:", err?.message);
    return { success: false, error: "service_unavailable", status: 503 };
  }

  // Pre-authentication IP rate limit before any DB/password check
  try {
    if (await checkIpRateLimit(ip)) {
      return { success: false, error: "rate_limited", status: 429 };
    }
  } catch (err: any) {
    console.error("checkIpRateLimit error (failing closed):", err?.message);
    return { success: false, error: "service_unavailable", status: 503 };
  }

  // Check rate limiting and lockout from database (Pack risk T8) — fail CLOSED on DB error
  let lockout: { locked: boolean; remainingMs?: number };
  try {
    lockout = await checkLockout(normEmail);
  } catch (err: any) {
    console.error("checkLockout error (failing closed):", err?.message);
    return { success: false, error: "service_unavailable", status: 503 };
  }
  if (lockout.locked) {
    return { success: false, error: "account_locked", status: 429 };
  }

  // Query user (sessions and users are exempt from tenant RLS)
  const res = await pool.query(
    `SELECT id, email, role, password_hash, name, name_ar
       FROM users
      WHERE email = $1`,
    [normEmail]
  );

  if (res.rows.length === 0) {
    // Unknown email: run dummy bcrypt compare (cost 10) to equalise timing with real passwords
    await bcrypt.compare(password, DUMMY_HASH);
    try {
      await recordFailedAttempt(normEmail);
    } catch (err: any) {
      console.error("recordFailedAttempt error (failing closed):", err?.message);
      return { success: false, error: "service_unavailable", status: 503 };
    }
    await pool.query(
      `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
       VALUES (NULL, NULL, 'LOGIN_FAILED', 'users', $1)`,
      [normEmail]
    ).catch(() => {});
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  const userRow = res.rows[0];

  // Compare password against stored hash (both cost 10)
  const isValid = await bcrypt.compare(password, userRow.password_hash || "");
  if (!isValid) {
    try {
      await recordFailedAttempt(normEmail);
    } catch (err: any) {
      console.error("recordFailedAttempt error (failing closed):", err?.message);
      return { success: false, error: "service_unavailable", status: 503 };
    }
    await pool.query(
      `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
       VALUES ($1, NULL, 'LOGIN_FAILED', 'users', $2)`,
      [userRow.id, normEmail]
    ).catch(() => {});
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  // Generate 32-byte cryptographically secure random token
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);

  // Final lock check, counter reset, and session creation in ONE transaction against the same lockout row
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const lockRowRes = await client.query(
      "SELECT locked_until FROM login_lockout WHERE email = $1 FOR UPDATE",
      [normEmail]
    );
    const lockedUntil = lockRowRes.rows[0]?.locked_until;
    if (lockedUntil && new Date(lockedUntil).getTime() > Date.now()) {
      await client.query("ROLLBACK");
      return { success: false, error: "account_locked", status: 429 };
    }
    await client.query(
      "UPDATE login_lockout SET failed_attempts = 0, locked_until = NULL WHERE email = $1",
      [normEmail]
    );
    await client.query(
      `INSERT INTO sessions (token_hash, user_id, expires_at)
       VALUES ($1, $2, NOW() + interval '7 days')`,
      [tokenHash, userRow.id]
    );
    await client.query("COMMIT");
  } catch (err: any) {
    await client.query("ROLLBACK").catch(() => {});
    console.error("signIn session/lockout transaction error:", err?.message);
    return { success: false, error: "service_unavailable", status: 503 };
  } finally {
    client.release();
  }

  // Audit login event
  await pool.query(
    `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
     VALUES ($1, NULL, 'LOGIN', 'users', $2)`,
    [userRow.id, String(userRow.id)]
  ).catch((err) => {
    console.warn("Failed to write login audit row:", err.message);
  });

  const user: UserSession = {
    id: userRow.id,
    email: userRow.email,
    role: userRow.role as Role,
    name: userRow.name,
    name_ar: userRow.name_ar,
  };

  return { success: true, token, user };
}

export async function signOut(token: string): Promise<void> {
  if (!token) return;
  await ensureRuntimeRoleGuard(pool);
  const tokenHash = hashToken(token);
  await pool.query(`DELETE FROM sessions WHERE token_hash = $1`, [tokenHash]);
}

/**
 * Backward compatibility helper for existing code expecting getAuthContext
 */
export async function getAuthContext(req: Request) {
  const user = await who(req);
  if (!user) {
    throw new Error("UNAUTHORIZED: missing or invalid session cookie");
  }
  const clubId = tenantFor(user);
  return { user, clubId };
}
