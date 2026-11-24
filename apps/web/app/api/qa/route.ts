// apps/web/app/api/qa/route.ts
/**
 * /api/qa
 * Implements Pack §4.2: QA Review, Decisions, Tolerances, Signoffs, Snapshots.
 */

import { wrapRoute, apiResponse, apiError } from "../../../lib/tg/core.ts";

// Allowed roles for QA: admin, qa_lead, coach, td, analyst
const QA_ROLES = ["admin", "qa_lead", "coach", "td", "analyst"] as const;

export const GET = wrapRoute([...QA_ROLES], async ({ op, club, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 4)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});

export const POST = wrapRoute([...QA_ROLES], async ({ op, club, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  // Phase 1 stub dispatcher (full ops in Phase 4)
  return apiError("not_implemented", 501, `العملية ${op} غير منفذة بعد`, { op, club });
});
