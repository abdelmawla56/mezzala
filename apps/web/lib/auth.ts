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

/**
 * Check if an email is locked out due to repeated failed attempts.
 * Stored in database table `login_lockout` so it survives process restarts and multiple instances.
 */
export async function checkLockout(email: string): Promise<{ locked: boolean; remainingMs?: number }> {
  try {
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
  } catch (err: any) {
    console.error("checkLockout query error:", err.message);
    return { locked: false };
  }
}

/**
 * Record a failed attempt in `login_lockout`.
 * Automatically locks the account for LOCKOUT_DURATION_MS once MAX_FAILED_ATTEMPTS is reached.
 */
export async function recordFailedAttempt(email: string): Promise<{ locked: boolean; attempts: number }> {
  const normEmail = email.toLowerCase().trim();
  try {
    const res = await pool.query(
      `INSERT INTO login_lockout (email, failed_attempts, last_failed_at)
       VALUES ($1, 1, now())
       ON CONFLICT (email) DO UPDATE SET
         failed_attempts = login_lockout.failed_attempts + 1,
         last_failed_at = now()
       RETURNING failed_attempts`,
      [normEmail]
    );
    const attempts = res.rows[0]?.failed_attempts ?? 1;
    if (attempts >= MAX_FAILED_ATTEMPTS) {
      const lockedUntil = new Date(Date.now() + LOCKOUT_DURATION_MS);
      await pool.query(
        "UPDATE login_lockout SET locked_until = $1 WHERE email = $2",
        [lockedUntil, normEmail]
      );
      return { locked: true, attempts };
    }
    return { locked: false, attempts };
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

  // Check rate limiting and lockout from database (Pack risk T8)
  const lockout = await checkLockout(email);
  if (lockout.locked) {
    return { success: false, error: "account_locked", status: 429 };
  }

  // Query user (sessions and users are exempt from tenant RLS)
  const res = await pool.query(
    `SELECT id, email, role, password_hash, name, name_ar
       FROM users
      WHERE email = $1`,
    [email.toLowerCase().trim()]
  );

  if (res.rows.length === 0) {
    // Unknown email: run dummy bcrypt compare (cost 10) to equalise timing with real passwords
    await bcrypt.compare(password, DUMMY_HASH);
    await recordFailedAttempt(email);
    await pool.query(
      `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
       VALUES (NULL, NULL, 'LOGIN_FAILED', 'users', $1)`,
      [email]
    ).catch(() => {});
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  const userRow = res.rows[0];

  // Compare password against stored hash (both cost 10)
  const isValid = await bcrypt.compare(password, userRow.password_hash || "");
  if (!isValid) {
    await recordFailedAttempt(email);
    await pool.query(
      `INSERT INTO audit_log (user_id, club_id, action, entity, entity_id)
       VALUES ($1, NULL, 'LOGIN_FAILED', 'users', $2)`,
      [userRow.id, email]
    ).catch(() => {});
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  // Successful login: reset failed attempts in DB
  await resetFailedAttempts(email);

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
