// apps/web/app/api/media/route.ts
/**
 * /api/media
 * Implements Pack §4.4 Media Ops:
 * - GET status (admin, coach, td, analyst, annotator, qa_lead)
 * - GET play (checkPlay: never board; player only with player_clips flag + own clip)
 * - GET/POST parts (admin, qa_lead, analyst)
 * - POST start, finish, link, local (admin, qa_lead, analyst)
 */

import { wrapRoute, apiResponse, apiError, type Role } from "../../../lib/tg/core.ts";
import {
  getMediaStatus,
  getMediaPlay,
  getMediaParts,
  startMediaUpload,
  finishMediaUpload,
  linkMedia,
  localMedia,
  MAX_PLAY_EXPIRES_S,
  MAX_PART_EXPIRES_S,
} from "../../../lib/media/store.ts";

const STATUS_ROLES: Role[] = ["admin", "coach", "td", "analyst", "annotator", "qa_lead"];
const PLAY_ROLES: Role[] = ["admin", "coach", "td", "analyst", "annotator", "qa_lead", "player"];
const WRITE_ROLES: Role[] = ["admin", "qa_lead", "analyst"];

export const GET = wrapRoute(null, async ({ op, club, user, searchParams }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  let result;
  switch (op) {
    case "status": {
      if (!STATUS_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const assetId = Number(searchParams.get("asset_id") || searchParams.get("id"));
      result = await getMediaStatus(club, user.id, assetId);
      break;
    }

    case "play": {
      if (!PLAY_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const assetId = Number(searchParams.get("asset_id") || searchParams.get("id"));
      const expParam = searchParams.get("expires_in");
      const expiresIn = expParam !== null ? Number(expParam) : MAX_PLAY_EXPIRES_S;
      const annParam = searchParams.get("ann") || searchParams.get("ann_id");
      const annId = annParam !== null ? Number(annParam) : undefined;
      result = await getMediaPlay(club, user.id, user.role, assetId, expiresIn, annId);
      break;
    }

    case "parts": {
      if (!WRITE_ROLES.includes(user.role)) {
        return apiError("forbidden", 403);
      }
      const assetId = Number(searchParams.get("asset_id") || searchParams.get("id"));
      const rawStartParam = searchParams.get("start_part");
      const rawEndParam = searchParams.get("end_part");
      if (rawStartParam === "" || rawEndParam === "") {
        return apiError("invalid_part_range", 400, "نطاق الأجزاء غير صالح");
      }
      const startPart = rawStartParam === null ? 1 : Number(rawStartParam);
      const endPart = rawEndParam === null ? startPart : Number(rawEndParam);
      const expParam = searchParams.get("expires_in");
      const expiresIn = expParam !== null ? Number(expParam) : MAX_PART_EXPIRES_S;
      result = await getMediaParts(club, assetId, startPart, endPart, expiresIn);
      break;
    }

    default:
      return apiError("unknown_op", 400, `العملية ${op} غير مدعومة`);
  }

  if (result.status !== 200) {
    return apiError(result.error || "error", result.status, result.error_ar);
  }
  return apiResponse(result.data);
});

export const POST = wrapRoute(null, async ({ op, club, user, body }) => {
  if (!op) {
    return apiError("missing_op", 400);
  }

  if (!WRITE_ROLES.includes(user.role)) {
    return apiError("forbidden", 403);
  }

  let result;
  switch (op) {
    case "start":
      result = await startMediaUpload(club, user.id, body || {});
      break;

    case "parts": {
      const assetId = Number(body?.asset_id);
      // Validate start_part / end_part: if provided they must be safe integers; nulls and non-integers must not silently coerce to valid values.
      const rawStart = body?.start_part;
      const rawEnd = body?.end_part;
      if (
        (rawStart !== undefined && typeof rawStart !== "number") ||
        (rawEnd !== undefined && typeof rawEnd !== "number")
      ) {
        return apiError("invalid_part_range", 400, "نطاق الأجزاء يجب أن يكون أرقاماً");
      }
      const startPart = rawStart === undefined ? 1 : rawStart;
      const endPart = rawEnd === undefined ? startPart : rawEnd;
      const rawExp = body?.expires_in;
      const expiresIn = rawExp === undefined ? MAX_PART_EXPIRES_S : Number(rawExp);
      result = await getMediaParts(club, assetId, startPart, endPart, expiresIn);
      break;
    }

    case "finish":
      result = await finishMediaUpload(club, user.id, body || {});
      break;

    case "link":
      result = await linkMedia(club, user.id, body || {});
      break;

    case "local":
      result = await localMedia(club, user.id, body || {});
      break;

    default:
      return apiError("unknown_op", 400, `العملية ${op} غير مدعومة`);
  }

  if (result.status !== 200) {
    return apiError(result.error || "error", result.status, result.error_ar);
  }
  return apiResponse(result.data);
});
