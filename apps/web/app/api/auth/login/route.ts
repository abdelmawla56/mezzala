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
    if (originUrl.host === allowedUrl.host) return true;

    const host = req.headers.get("host");
    if (host && originUrl.host === host) return true;
  } catch {}

  return false;
}

export async function POST(req: Request) {
  // 1. Strict Origin check
  if (!isValidOrigin(req)) {
    return apiError("invalid_origin", 403);
  }

  // 2. Strict Content-Type enforcement
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("application/json")) {
    return apiError("content_type_required", 415);
  }

  // 3. Body parse
  let body: any = {};
  try {
    body = await req.json();
  } catch {
    return apiError("invalid_request", 400, "صيغة JSON غير صحيحة");
  }

  const { email, password } = body;
  if (!email || !password) {
    return apiError("invalid_credentials", 400, "البريد الإلكتروني وكلمة المرور مطلوبان");
  }

  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0].trim() ||
    req.headers.get("x-real-ip") ||
    "127.0.0.1";

  const result = await signIn(email, password, ip);
  if (!result.success || !result.token) {
    return apiError(result.error || "invalid_credentials", result.status || 401);
  }

  // Cookie: mz_session, httpOnly, sameSite lax, 7-day max-age
  const cookieVal = `mz_session=${result.token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800`;

  return apiResponse(
    { ok: true, user: result.user },
    200,
    { "Set-Cookie": cookieVal }
  );
}
