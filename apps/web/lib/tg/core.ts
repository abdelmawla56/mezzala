// apps/web/lib/tg/core.ts
/**
 * MEZZALA Core Tagging Utilities, Authentication, Tenancy, and Route Wrapper
 * Implements Pack §4 (API Shape), §5.1 (Auth), and §5.2 (Tenancy Rules).
 */

import { createHash } from "node:crypto";
import pool, { ensureRuntimeRoleGuard } from "../db.ts";
import { withTenant, tenantFor as tenantForFn, CLUBS, TEST_TENANT_ROLES, type ClubId } from "../db/with-tenant.ts";

export { withTenant, CLUBS, TEST_TENANT_ROLES, type ClubId };

export const ROLES = [
  "admin",
  "coach",
  "td",
  "analyst",
  "board",
  "player",
  "annotator",
  "qa_lead",
] as const;

export type Role = (typeof ROLES)[number];

export interface UserSession {
  id: number;
  email: string;
  role: Role;
  name?: string;
  name_ar?: string;
}

export interface RouteContext {
  req: Request;
  user: UserSession;
  club: ClubId;
  op: string;
  body?: any;
  searchParams: URLSearchParams;
}

export const ERROR_MESSAGES_AR: Record<string, string> = {
  unauthorized: "غير مصرح (تسجيل الدخول مطلوب)",
  forbidden: "غير مصرح لهذه الصلاحية",
  missing_op: "معامل العملية (op) مطلوب",
  unknown_op: "العملية المطلوبة غير مدعومة",
  invalid_request: "الطلب غير صالح",
  content_type_required: "نوع المحتوى يجب أن يكون application/json",
  invalid_origin: "المصدر (Origin) غير صالح أو غير مصرح به",
  rate_limited: "تم تجاوز الحد المسموح من الطلبات، يرجى المحاولة لاحقاً",
  account_locked: "الحساب مقفل مؤقتاً بسبب تكرار المحاولات الفاشلة",
  invalid_credentials: "البريد الإلكتروني أو كلمة المرور غير صحيحة",
  email_required: "البريد الإلكتروني مطلوب",
  password_required: "كلمة المرور مطلوبة",
  not_found: "العنصر غير موجود",
  duplicate: "العنصر مكرر بالفعل",
  conflict: "تعارض في البيانات",
  not_implemented: "العملية غير منفذة بعد",
  no_vendor: "لا يوجد مورد وسم ذكاء اصطناعي متصل بعد",
};

export function apiError(
  error: string,
  status = 400,
  customAr?: string,
  extra: Record<string, any> = {}
): Response {
  const error_ar = customAr || ERROR_MESSAGES_AR[error] || error;
  return Response.json(
    { error, error_ar, ...extra },
    {
      status,
      headers: {
        "Cache-Control": "private, no-store",
        "Content-Type": "application/json",
      },
    }
  );
}

export function apiResponse(data: any, status = 200, headers: HeadersInit = {}): Response {
  const normalized = new Headers(headers);
  if (!normalized.has("Cache-Control")) {
    normalized.set("Cache-Control", "private, no-store");
  }
  if (!normalized.has("Content-Type")) {
    normalized.set("Content-Type", "application/json");
  }
  return Response.json(data, {
    status,
    headers: normalized,
  });
}

export class SessionLookupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionLookupError";
  }
}

export function extractSessionToken(req: Request): string | null {
  let rawToken: string | null = null;

  // 1. From mz_session cookie
  const cookieHeader = req.headers.get("cookie");
  if (cookieHeader) {
    const cookies = Object.fromEntries(
      cookieHeader.split(";").map((c) => {
        const [k, ...v] = c.trim().split("=");
        return [k, v.join("=")];
      })
    );
    rawToken = cookies["mz_session"] || null;
  }

  // 2. Fallback to Authorization: Bearer <token>
  if (!rawToken) {
    const authHeader = req.headers.get("authorization");
    if (authHeader && authHeader.startsWith("Bearer ")) {
      rawToken = authHeader.slice(7).trim();
    }
  }

  return rawToken || null;
}

/**
 * Extracts and validates the authenticated user from the session cookie or authorization header.
 * Pack §5.1: token stored as SHA-256 hash in sessions table, 7-day expiry.
 * Throws SessionLookupError on DB failure so callers return 503 (never signed-out 401).
 */
export async function who(req: Request): Promise<UserSession | null> {
  const rawToken = extractSessionToken(req);
  if (!rawToken) return null;

  const tokenHash = createHash("sha256").update(rawToken).digest("hex");

  try {
    await ensureRuntimeRoleGuard(pool);
    const res = await pool.query(
      `SELECT u.id, u.email, u.role, u.name, u.name_ar, s.expires_at
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1`,
      [tokenHash]
    );

    if (res.rows.length === 0) return null;

    const row = res.rows[0];
    if (new Date(row.expires_at) <= new Date()) {
      return null;
    }

    return {
      id: row.id,
      email: row.email,
      role: row.role as Role,
      name: row.name,
      name_ar: row.name_ar,
    };
  } catch (err: any) {
    throw new SessionLookupError(err?.message || "session lookup failed");
  }
}

/**
 * Derives tenant per Pack §5.2 Rule 3:
 * Exactly two tenants: GCLUB and TEST-000. The user has NO club.
 * tenantFor(user, requested) returns TEST-000 only when it is requested and the role
 * is admin, qa_lead, annotator or analyst; every other request acts in GCLUB.
 */
export function tenantFor(user: UserSession, requested?: string | null): ClubId {
  return tenantForFn(user, requested);
}

/**
 * Validates request Origin against configured WEB_ORIGIN (scheme + host + port).
 */
export function isValidOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true; // Direct/same-origin curl or server-to-server

  const allowedOrigin = process.env.WEB_ORIGIN || "http://localhost:3600";
  try {
    const originUrl = new URL(origin);
    const allowedUrl = new URL(allowedOrigin);
    if (originUrl.origin === allowedUrl.origin) return true;
  } catch {}

  return false;
}

/**
 * Route wrapper enforcing Ground Rule 5:
 * - Responses carry Cache-Control: private, no-store
 * - Signed out gives 401 on every route before any other logic
 * - Wrong role gives 403
 * - Strict Origin check and Content-Type: application/json on mutating requests
 * - Bilingual errors {error, error_ar}
 */
export function wrapRoute(
  allowedRoles: Role[] | null,
  handler: (ctx: RouteContext) => Promise<Response>
) {
  return async (req: Request): Promise<Response> => {
    // 1. Enforce Authentication first: signed-out gives 401 before ANY other logic; DB failure gives 503
    let user: UserSession | null = null;
    try {
      user = await who(req);
    } catch (err: any) {
      if (err instanceof SessionLookupError) {
        return apiError("service_unavailable", 503, "الخدمة غير متاحة مؤقتاً");
      }
      throw err;
    }
    if (!user) {
      return apiError("unauthorized", 401);
    }

    // 2. Enforce Role: wrong role gives 403
    if (allowedRoles && !allowedRoles.includes(user.role)) {
      return apiError("forbidden", 403);
    }

    const url = new URL(req.url);
    const searchParams = url.searchParams;

    // 3. Mutating request checks (POST, PUT, DELETE, PATCH)
    let body: any = null;
    let requestedClub: string | null = null;
    let op = searchParams.get("op") || "";

    if (["POST", "PUT", "DELETE", "PATCH"].includes(req.method)) {
      // Strict Origin check
      if (!isValidOrigin(req)) {
        return apiError("invalid_origin", 403);
      }

      // Content-Type enforcement (exact media type)
      const contentType = req.headers.get("content-type") || "";
      const mediaType = contentType.split(";")[0].trim().toLowerCase();
      if (mediaType !== "application/json") {
        return apiError("content_type_required", 415);
      }

      try {
        body = await req.json();
      } catch {
        return apiError("invalid_request", 400, "صيغة JSON غير صحيحة");
      }

      if (body && typeof body === "object" && !Array.isArray(body)) {
        if (body.op !== undefined && body.op !== null) {
          if (typeof body.op !== "string") {
            return apiError("invalid_request", 400, "المعامل op يجب أن يكون نصاً");
          }
          op = body.op;
        }
        if (body.club !== undefined && body.club !== null) {
          if (typeof body.club !== "string") {
            return apiError("invalid_request", 400, "المعامل club يجب أن يكون نصاً");
          }
          requestedClub = body.club;
        }
      }
    } else {
      requestedClub = searchParams.get("club");
    }

    // 4. Resolve tenant using tenantFor per Rule 3
    const club = tenantFor(user, requestedClub);

    try {
      return await handler({ req, user, club, op, body, searchParams });
    } catch (err: any) {
      console.error(`Unhandled error in route handler [op=${op}]:`, err);
      return apiError("internal_error", 500, "حدث خطأ غير متوقع في الخادم");
    }
  };
}
