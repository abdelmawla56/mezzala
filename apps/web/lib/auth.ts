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

// Fixed bcrypt hash for timing equalization when email is not found in database
const DUMMY_HASH = "$2a$10$N9qo8uLOickgx2ZMRZoMyeIjZAgcfl7p92ldGxad68LJZdL17lhWy";

const MAX_FAILED_ATTEMPTS = 5;
const LOCKOUT_DURATION_MS = 15 * 60 * 1000; // 15 minutes

interface AttemptRecord {
  attempts: number;
  lockoutUntil?: number;
}

const failedAttempts = new Map<string, AttemptRecord>();

function getAttemptKey(email: string, ip: string): string {
  return `${email.toLowerCase()}:${ip}`;
}

export function checkLockout(email: string, ip: string): { locked: boolean; remainingMs?: number } {
  const key = getAttemptKey(email, ip);
  const rec = failedAttempts.get(key);
  if (!rec || !rec.lockoutUntil) return { locked: false };

  const now = Date.now();
  if (now < rec.lockoutUntil) {
    return { locked: true, remainingMs: rec.lockoutUntil - now };
  }

  // Lockout expired, reset
  failedAttempts.delete(key);
  return { locked: false };
}

export function recordFailedAttempt(email: string, ip: string): void {
  const key = getAttemptKey(email, ip);
  const rec = failedAttempts.get(key) || { attempts: 0 };
  rec.attempts += 1;

  if (rec.attempts >= MAX_FAILED_ATTEMPTS) {
    rec.lockoutUntil = Date.now() + LOCKOUT_DURATION_MS;
  }

  failedAttempts.set(key, rec);
}

export function resetFailedAttempts(email: string, ip: string): void {
  failedAttempts.delete(getAttemptKey(email, ip));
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

  // Check rate limiting and lockout (Pack risk T8)
  const lockout = checkLockout(email, ip);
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
    // Unknown email: run dummy bcrypt compare to equalise timing with real passwords
    await bcrypt.compare(password, DUMMY_HASH);
    recordFailedAttempt(email, ip);
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  const userRow = res.rows[0];

  // Compare password against stored hash
  const isValid = await bcrypt.compare(password, userRow.password_hash || "");
  if (!isValid) {
    recordFailedAttempt(email, ip);
    return { success: false, error: "invalid_credentials", status: 401 };
  }

  // Successful login: reset failed attempts
  resetFailedAttempts(email, ip);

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
