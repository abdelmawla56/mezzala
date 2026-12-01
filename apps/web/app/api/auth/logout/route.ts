// apps/web/app/api/auth/logout/route.ts
import { signOut } from "../../../../lib/auth.ts";
import { apiError, apiResponse, extractSessionToken, isValidOrigin } from "../../../../lib/tg/core.ts";

export async function POST(req: Request) {
  if (!isValidOrigin(req)) {
    return apiError("invalid_origin", 403);
  }

  const rawToken = extractSessionToken(req);

  if (rawToken) {
    try {
      await signOut(rawToken);
    } catch {
      return apiError("service_unavailable", 503, "الخدمة غير متاحة مؤقتاً");
    }
  }

  const isProduction = process.env.NODE_ENV === "production" && process.env.ALLOW_INSECURE_COOKIE !== "true";
  const cookieVal = `mz_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${isProduction ? "; Secure" : ""}`;

  return apiResponse(
    { ok: true, message: "logged out" },
    200,
    { "Set-Cookie": cookieVal }
  );
}
