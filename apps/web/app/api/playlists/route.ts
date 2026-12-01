// apps/web/app/api/playlists/route.ts
/**
 * /api/playlists
 * Implements Pack §4.4: Playlists, Clips, Items, Sharing.
 */

import { wrapRoute, apiResponse, apiError } from "../../../lib/tg/core.ts";

export const GET = wrapRoute(null, async ({ op, club, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 7)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});

export const POST = wrapRoute(null, async ({ op, club, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 7)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});
