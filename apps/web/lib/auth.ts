// apps/web/lib/auth.ts
/**
 * Authentication module implementing MEZZALA Developer Pack §5.1 & Risk T8.
 * Password authentication with bcrypt, timing equalization, 32-byte tokens,
 * SHA-256 hash in sessions table, 7-day expiry, lockout, and audit logging.
 */

import { randomBytes, createHash } from "node:crypto";
import bcrypt from "bcryptjs";
import pool from "./db.ts";
import { who, tenantFor, type UserSession, type Role } from "./tg/core.ts";

export { who, tenantFor };

// Bcrypt cost factor: 10 rounds for both real user passwords and dummy hash timing equalization
export const BCRYPT_ROUNDS = 10;
export const DUMMY_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// ---------------------------------------------------------------------------
// IP-based pre-authentication rate limit (Round 1a fix: CodeRabbit finding)
// In-memory, keyed by client IP. Resets on a rolling per-minute window.
// Limit: 20 attempts per minute per IP. Export resetIpRateLimit for tests.
// ---------------------------------------------------------------------------
interface IpBucket { count: number; resetAt: number }
const ipBuckets = new Map<string, IpBucket>();
export const IP_RATE_LIMIT = 20;
export const IP_RATE_WINDOW_MS = 60_000;

export function checkIpRateLimit(ip: string): boolean {
  const limit =
    process.env.NODE_ENV !== "production" && (ip === "127.0.0.1" || ip === "::1")
      ? 500
      : IP_RATE_LIMIT;
  const now = Date.now();
  let bucket = ipBuckets.get(ip);
  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + IP_RATE_WINDOW_MS };
    ipBuckets.set(ip, bucket);
  }
  bucket.count += 1;
  return bucket.count > limit;
}

/** Reset all IP buckets — for tests only. */
export function resetIpRateLimit(): void {
  ipBuckets.clear();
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
    [email.toLowerCase().trim()]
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
 * Atomic upsert: increments counter and sets locked_until in one statement (Round 1a fix).
 */
export async function recordFailedAttempt(email: string): Promise<{ locked: boolean; attempts: number }> {
  const normEmail = email.toLowerCase().trim();
  try {
    const res = await pool.query(
      `INSERT INTO login_lockout (email, failed_attempts, last_failed_at, locked_until)
       VALUES ($1, 1, now(), CASE WHEN 1 >= $2 THEN now() + ($3 * interval '1 ms') ELSE NULL END)
       ON CONFLICT (email) DO UPDATE SET
         failed_attempts = login_lockout.failed_attempts + 1,
         last_failed_at = now(),
         locked_until = CASE
           WHEN login_lockout.failed_attempts + 1 >= $2 THEN now() + ($3 * interval '1 ms')
           ELSE NULL
         END
       RETURNING failed_attempts, locked_until`,
      [normEmail, MAX_FAILED_ATTEMPTS, LOCKOUT_DURATION_MS]
    );
    const attempts = res.rows[0]?.failed_attempts ?? 1;
    const locked = res.rows[0]?.locked_until != null;
    return { locked, attempts };
  } catch (err: any) {
    console.error("recordFailedAttempt query error:", err.message);
    return { locked: false, attempts: 1 };
  }
}

/**
 * Reset failed attempts on successful authentication.
 */
export async function resetFailedAttempts(email: string): Promise<void> {
  try {
    await pool.query(
      "UPDATE login_lockout SET failed_attempts = 0, locked_until = NULL WHERE email = $1",
      [email.toLowerCase().trim()]
    );
  } catch (err: any) {
    console.error("resetFailedAttempts query error:", err.message);
  }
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
  ip = "127.0.0.1"
): Promise<SignInResult> {
  if (!email || !password) {
    return { success: false, error: "email_and_password_required", status: 400 };
  }

  const normEmail = email.toLowerCase().trim();

  // Pre-authentication IP rate limit before any DB/password check
  if (checkIpRateLimit(ip)) {
    return { success: false, error: "rate_limited", status: 429 };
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
    await recordFailedAttempt(normEmail);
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
    await recordFailedAttempt(normEmail);
    await pool.query(
      `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
       VALUES ($1, NULL, 'LOGIN_FAILED', 'users', $2)`,
      [userRow.id, normEmail]
    ).catch(() => {});
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  // Successful login: reset failed attempts in DB
  await resetFailedAttempts(normEmail);

  // Generate 32-byte cryptographically secure random token
  const token = randomBytes(32).toString("hex");
  const tokenHash = hashToken(token);

  // Store in sessions with 7-day expiry
  await pool.query(
    `INSERT INTO sessions (token_hash, user_id, expires_at)
     VALUES ($1, $2, NOW() + interval '7 days')`,
    [tokenHash, userRow.id]
  );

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
