// apps/web/app/api/auth/login/route.ts
import { signIn } from "../../../../lib/auth.ts";
import { apiError, apiResponse } from "../../../../lib/tg/core.ts";

function isValidOrigin(req: Request): boolean {
  const origin = req.headers.get("origin");
  if (!origin) return true;

  const allowedOrigin = process.env.WEB_ORIGIN || "http://localhost:3600";
  try {
    const originUrl = new URL(origin);
    const allowedUrl = new URL(allowedOrigin);
    if (originUrl.origin === allowedUrl.origin) return true;
  } catch {}

  return false;
}

export function extractClientIp(req: Request): string | null {
  if (process.env.TRUST_PROXY === "true") {
    return (
      req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
      req.headers.get("x-real-ip")?.trim() ||
      null
    );
  }
  return null;
}

export async function POST(req: Request) {
  // 1. Strict Origin check (scheme + host + port)
  if (!isValidOrigin(req)) {
    return apiError("invalid_origin", 403);
  }

  // 2. Strict Content-Type enforcement (exact media type)
  const contentType = req.headers.get("content-type") || "";
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType !== "application/json") {
    return apiError("content_type_required", 415);
  }

  // 3. Body parse & runtime schema validation
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return apiError("invalid_request", 400, "صيغة JSON غير صحيحة");
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return apiError("invalid_request", 400, "الطلب غير صالح");
  }
  const rawEmail = (body as Record<string, unknown>).email;
  const rawPassword = (body as Record<string, unknown>).password;
  if (typeof rawEmail !== "string" || typeof rawPassword !== "string") {
    return apiError("invalid_request", 400, "البريد الإلكتروني وكلمة المرور يجب أن يكونا نصاً");
  }
  const email = rawEmail.trim();
  const password = rawPassword;
  if (!email || !password) {
    return apiError("invalid_credentials", 400, "البريد الإلكتروني وكلمة المرور مطلوبان");
  }

  const ip = extractClientIp(req);

  const result = await signIn(email, password, ip);
  if (!result.success || !result.token) {
    return apiError(result.error || "invalid_credentials", result.status || 401);
  }

  // Cookie: mz_session, httpOnly, sameSite lax, 7-day max-age, Secure in production
  const isProduction = process.env.NODE_ENV === "production" && process.env.ALLOW_INSECURE_COOKIE !== "true";
  const cookieVal = `mz_session=${result.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${isProduction ? "; Secure" : ""}`;

  return apiResponse(
    { ok: true, user: result.user },
    200,
    { "Set-Cookie": cookieVal }
  );
}
