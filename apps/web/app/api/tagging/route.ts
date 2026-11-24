// apps/web/app/api/tagging/route.ts
/**
 * /api/tagging
 * Implements Pack §4.1: Matches, Annotations, Timeline, Passes, Lineups, etc.
 */

import { wrapRoute, apiResponse, apiError } from "../../../lib/tg/core.ts";

export const GET = wrapRoute(null, async ({ op, club, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 2)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});

export const POST = wrapRoute(null, async ({ op, club, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 3)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});
