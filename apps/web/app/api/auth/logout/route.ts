// apps/web/app/api/auth/logout/route.ts
import { signOut } from "../../../../lib/auth.ts";
import { apiResponse } from "../../../../lib/tg/core.ts";

export async function POST(req: Request) {
  let rawToken: string | null = null;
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

  if (rawToken) {
    await signOut(rawToken).catch(() => {});
  }

  const cookieVal = `mz_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`;

  return apiResponse(
    { ok: true, message: "logged out" },
    200,
    { "Set-Cookie": cookieVal }
  );
}
