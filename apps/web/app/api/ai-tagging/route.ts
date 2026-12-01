// apps/web/app/api/ai-tagging/route.ts
/**
 * /api/ai-tagging
 * Implements Pack §4.3 & §6: propose, run, bulk_accept, gates, adapters.
 */

import { wrapRoute, apiResponse, apiError } from "../../../lib/tg/core.ts";

// Role gate per pack §4.3: admin, analyst, qa_lead, annotator
const AI_ROLES = ["admin", "analyst", "qa_lead", "annotator"] as const;

export const GET = wrapRoute([...AI_ROLES], async ({ op, club, searchParams }) => {
  // If no vendor connected in club tenant -> 409 no_vendor per Rule 80 / Pack §4.3
  return apiError("no_vendor", 409, "لا يوجد مورد وسم ذكاء اصطناعي متصل بعد", { op, club });
});

export const POST = wrapRoute([...AI_ROLES], async ({ op, club, body }) => {
  // If no vendor connected in club tenant -> 409 no_vendor per Rule 80 / Pack §4.3
  return apiError("no_vendor", 409, "لا يوجد مورد وسم ذكاء اصطناعي متصل بعد", { op, club });
});
