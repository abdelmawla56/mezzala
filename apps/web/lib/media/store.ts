// apps/web/lib/media/store.ts
/**
 * Media Operations Module implementing MEZZALA Developer Pack §4.4:
 * - GET status: asset status + idempotent worker job ingestion + multipart resume parts
 * - GET play: checkPlay gate + presigned GET (max 600s, proxy preferred) + media-play audit
 * - POST start: active rights_record + CQ-008 gate + video/* + max 20GB + S3 multipart start
 * - GET/POST parts: presigned S3 UploadPart URLs (max 3600s)
 * - POST finish: complete multipart + HEAD size check + enqueue hash/probe/proxy/thumbnails
 * - POST link: external_link (Pack store.ts:356-381)
 * - POST local: local_unregistered (Pack store.ts:356-381)
 *
 * Declared deviation from Pack §4.4:
 * The pack's `chunk` op and HMAC stream URL are replaced by direct S3 multipart upload
 * (`start`, `parts`, `finish`) and presigned GET (`play`) due to Risks T4 and T5.
 */

import type { PoolClient } from "pg";
import pool from "../db.ts";
import { withTenant, type ClubId } from "../db/with-tenant.ts";
import type { Role } from "../tg/core.ts";
import { enqueue } from "./jobs.ts";
import {
  startMultipart,
  presignPart,
  completeMultipart,
  listParts,
  head,
  presignGet,
  objectKey,
} from "../storage/s3.ts";

export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024 * 1024; // 20 GB
export const MAX_PLAY_EXPIRES_S = 600;
export const MAX_PART_EXPIRES_S = 3600;

export interface MediaResult<T = any> {
  status: number;
  data?: T;
  error?: string;
  error_ar?: string;
}

async function writeAudit(
  c: PoolClient,
  userId: number | null,
  clubId: ClubId,
  action: string,
  entity: string,
  entityId: string,
  detail: Record<string, unknown> = {}
): Promise<void> {
  await c.query(
    `INSERT INTO audit_log (club_id, user_id, action, entity, entity_id, payload)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [clubId, userId, action, entity, entityId, JSON.stringify(detail)]
  );
}

/**
 * Idempotently ingests worker results from media_job & media_derivative into media_asset.
 * Runs when `status` or `match&id` is read (no cron).
 * - hash.matches_expected === false -> marks upload_state='failed' and writes an audit row once.
 * - hash.sha256 -> stored when missing.
 * - probe -> fills probe columns (duration_ms, width, height, fps, video_codec, audio_codec, bit_rate, container, keyframe_max_gap_s).
 * - proxy -> fills proxy_key when succeeded.
 * Returns { asset, jobs, derivatives, ready }.
 */
export async function ingestJobResults(
  c: PoolClient,
  clubId: ClubId,
  assetId: number,
  userId: number | null = null
): Promise<{ asset: any; jobs: any[]; derivatives: any[]; ready: boolean } | null> {
  const assetRes = await c.query(
    `SELECT * FROM media_asset WHERE id = $1 AND club_id = $2 FOR UPDATE`,
    [assetId, clubId]
  );
  if (assetRes.rows.length === 0) return null;
  let asset = assetRes.rows[0];

  const jobsRes = await c.query(
    `SELECT * FROM media_job WHERE club_id = $1 AND asset_ref = $2 ORDER BY id DESC`,
    [clubId, String(assetId)]
  );
  const jobs = jobsRes.rows;

  const derivRes = await c.query(
    `SELECT * FROM media_derivative WHERE club_id = $1 AND asset_ref = $2 ORDER BY id ASC`,
    [clubId, String(assetId)]
  );
  const derivatives = derivRes.rows;

  // Latest job per kind
  const latestByKind: Record<string, any> = {};
  for (const j of jobs) {
    if (!latestByKind[j.kind]) latestByKind[j.kind] = j;
  }

  const hashJob = latestByKind["hash"];
  const probeJob = latestByKind["probe"];
  const proxyJob = latestByKind["proxy"];

  // 1. Hash result ingestion
  if (hashJob && hashJob.status === "succeeded" && hashJob.result) {
    const r = hashJob.result;
    if (r.matches_expected === false) {
      if (asset.upload_state !== "failed") {
        const upd = await c.query(
          `UPDATE media_asset SET upload_state = 'failed'
            WHERE id = $1 AND club_id = $2 RETURNING *`,
          [assetId, clubId]
        );
        asset = upd.rows[0];
        await writeAudit(c, userId, clubId, "MEDIA_HASH_MISMATCH", "media_asset", String(assetId), {
          actual_sha256: r.sha256 ?? null,
        });
      }
    } else if (r.sha256 && !asset.sha256) {
      const upd = await c.query(
        `UPDATE media_asset
            SET sha256 = $1,
                bytes = COALESCE(bytes, $2)
          WHERE id = $3 AND club_id = $4 RETURNING *`,
        [r.sha256, r.bytes ?? null, assetId, clubId]
      );
      asset = upd.rows[0];
    }
  } else if (hashJob && hashJob.status === "failed" && asset.upload_state !== "failed") {
    const upd = await c.query(
      `UPDATE media_asset SET upload_state = 'failed' WHERE id = $1 AND club_id = $2 RETURNING *`,
      [assetId, clubId]
    );
    asset = upd.rows[0];
  }

  // 2. Probe result ingestion (write only non-null results)
  if (probeJob && probeJob.status === "succeeded" && probeJob.result) {
    const p = probeJob.result;
    const probeFields = [
      "duration_ms",
      "width",
      "height",
      "fps",
      "video_codec",
      "audio_codec",
      "bit_rate",
      "container",
      "keyframe_max_gap_s",
    ] as const;
    const hasNewNonNull = probeFields.some((f) => p[f] != null && asset[f] === null);
    if (hasNewNonNull) {
      const upd = await c.query(
        `UPDATE media_asset
            SET duration_ms        = COALESCE(duration_ms, $1),
                width              = COALESCE(width, $2),
                height             = COALESCE(height, $3),
                fps                = COALESCE(fps, $4),
                video_codec        = COALESCE(video_codec, $5),
                audio_codec        = COALESCE(audio_codec, $6),
                bit_rate           = COALESCE(bit_rate, $7),
                container          = COALESCE(container, $8),
                keyframe_max_gap_s = COALESCE(keyframe_max_gap_s, $9)
          WHERE id = $10 AND club_id = $11 RETURNING *`,
        [
          p.duration_ms ?? null,
          p.width ?? null,
          p.height ?? null,
          p.fps ?? null,
          p.video_codec ?? null,
          p.audio_codec ?? null,
          p.bit_rate ?? null,
          p.container ?? null,
          p.keyframe_max_gap_s ?? null,
          assetId,
          clubId,
        ]
      );
      asset = upd.rows[0];
    }
  }

  // 3. Proxy result ingestion
  if (proxyJob && proxyJob.status === "succeeded" && proxyJob.result?.proxy_key) {
    if (!asset.proxy_key) {
      const upd = await c.query(
        `UPDATE media_asset SET proxy_key = $1 WHERE id = $2 AND club_id = $3 RETURNING *`,
        [proxyJob.result.proxy_key, assetId, clubId]
      );
      asset = upd.rows[0];
    }
  }

  const ready =
    asset.upload_state === "completed" &&
    asset.kind !== "external_link" &&
    asset.kind !== "local_unregistered" &&
    Boolean(
      hashJob &&
        hashJob.status === "succeeded" &&
        typeof hashJob.result?.sha256 === "string" &&
        hashJob.result.sha256.length > 0 &&
        hashJob.result?.matches_expected !== false
    ) &&
    Boolean(
      probeJob &&
        probeJob.status === "succeeded" &&
        typeof probeJob.result?.duration_ms === "number" &&
        probeJob.result.duration_ms > 0
    );

  return { asset, jobs, derivatives, ready };
}

/**
 * Idempotently ingests job results for all original/proxy assets on a match (used by match&id).
 */
export async function ingestJobResultsForMatch(
  c: PoolClient,
  clubId: ClubId,
  matchId: number,
  userId: number | null = null
): Promise<any[]> {
  const res = await c.query(
    `SELECT * FROM media_asset WHERE match_id = $1 AND club_id = $2 ORDER BY id`,
    [matchId, clubId]
  );
  const out: any[] = [];
  for (const row of res.rows) {
    if (row.kind === "original" || row.kind === "proxy") {
      const ingested = await ingestJobResults(c, clubId, row.id, userId);
      if (ingested) {
        out.push({ ...ingested.asset, ready: ingested.ready });
        continue;
      }
    }
    out.push({ ...row, ready: false });
  }
  return out;
}

/**
 * GET /api/media?op=status&asset_id=...
 * Pack §4.4: returns asset state, job ingestion results, derivatives, and uploaded parts for resume.
 */
export async function getMediaStatus(
  clubId: ClubId,
  userId: number,
  assetId: number
): Promise<MediaResult> {
  if (!assetId) {
    return { status: 400, error: "asset_id_required", error_ar: "معرف الوسائط مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const ingested = await ingestJobResults(c, clubId, assetId, userId);
    if (!ingested) {
      return { status: 404, error: "not_found", error_ar: "ملف الوسائط غير موجود" };
    }

    const { asset, jobs, derivatives, ready } = ingested;

    let uploadedParts: Array<{ PartNumber: number; ETag: string; Size: number }> = [];
    let uploadedBytes = 0;

    if (
      asset.upload_state === "uploading" &&
      asset.storage_key &&
      asset.upload_part_data?.uploadId &&
      process.env.MZ_STORAGE !== "local"
    ) {
      try {
        uploadedParts = await listParts(
          clubId,
          asset.storage_key,
          String(asset.upload_part_data.uploadId)
        );
        uploadedBytes = uploadedParts.reduce((acc, p) => acc + (p.Size || 0), 0);
      } catch {
        // Upload may have been completed or aborted in S3
      }
    }

    return {
      status: 200,
      data: {
        asset: {
          ...asset,
          bytes: asset.bytes !== null ? Number(asset.bytes) : null,
          duration_ms: asset.duration_ms !== null ? Number(asset.duration_ms) : null,
          bit_rate: asset.bit_rate !== null ? Number(asset.bit_rate) : null,
        },
        ready,
        uploaded_parts: uploadedParts,
        uploaded_bytes: uploadedBytes,
        jobs: jobs.map((j) => ({
          id: j.id,
          kind: j.kind,
          status: j.status,
          last_error: j.last_error,
          result: j.result,
          idempotency_key: j.idempotency_key,
        })),
        derivatives,
      },
    };
  });
}

/**
 * checkPlay (Pack §4.4):
 * - Never board -> 403
 * - Player ONLY when tenant_flag 'player_clips' is active AND `ann` is provided
 *   AND the annotation's participants include that player (shirt or player_key in match's own lineup) -> else 403
 * - Staff roles (admin, coach, td, analyst, annotator, qa_lead) -> allowed
 */
export async function checkPlay(
  c: PoolClient,
  clubId: ClubId,
  userId: number,
  userRole: Role,
  asset: any,
  annId?: number
): Promise<{ allowed: boolean; reason?: string }> {
  if (userRole === "board") {
    return { allowed: false, reason: "board_forbidden" };
  }

  if (userRole === "player") {
    const flagRes = await c.query(
      `SELECT value FROM tenant_flag
        WHERE club_id = $1 AND flag = 'player_clips'
        ORDER BY id DESC LIMIT 1`,
      [clubId]
    );
    const flagOn =
      flagRes.rows.length > 0 &&
      ["true", "on", "1", "enabled"].includes(String(flagRes.rows[0].value).toLowerCase());
    if (!flagOn) {
      return { allowed: false, reason: "player_clips_disabled" };
    }

    if (!annId || !Number.isInteger(annId) || annId <= 0) {
      return { allowed: false, reason: "ann_required" };
    }

    const userRes = await c.query(`SELECT shirt FROM users WHERE id = $1`, [userId]);
    const shirt = userRes.rows[0]?.shirt;
    if (shirt === null || shirt === undefined) {
      return { allowed: false, reason: "not_own_clip" };
    }

    const luRes = await c.query(
      `SELECT player_key FROM tg_lineup
        WHERE club_id = $1 AND match_id = $2 AND side = 'own' AND shirt = $3
        ORDER BY version DESC LIMIT 1`,
      [clubId, asset.match_id, shirt]
    );
    const playerKey = luRes.rows[0]?.player_key ?? null;

    const annRes = await c.query(
      `SELECT ar.participants
         FROM annotation a
         JOIN annotation_revision ar ON ar.annotation_id = a.id
        WHERE a.id = $1 AND a.match_id = $2 AND a.club_id = $3
        ORDER BY ar.rev DESC LIMIT 1`,
      [annId, asset.match_id, clubId]
    );
    if (annRes.rows.length === 0) {
      return { allowed: false, reason: "not_own_clip" };
    }

    const participants = annRes.rows[0].participants || {};
    const values: string[] = [];
    const collect = (v: unknown) => {
      if (v === null || v === undefined) return;
      if (Array.isArray(v)) v.forEach(collect);
      else if (typeof v === "object") Object.values(v as Record<string, unknown>).forEach(collect);
      else values.push(String(v));
    };
    collect(participants);

    const isOwnClip =
      values.includes(String(shirt)) ||
      (playerKey !== null && values.includes(String(playerKey)));

    if (!isOwnClip) {
      return { allowed: false, reason: "not_own_clip" };
    }

    // ASSUMED (Round 1c): A presigned URL for the whole match video is NOT a player's "own clip".
    // Refuse player playback until clip-scoped rendering exists.
    return { allowed: false, reason: "clip_rendering_unavailable" };
  }

  return { allowed: true };
}

/**
 * GET /api/media?op=play&asset_id=...&expires_in=...(&ann=...)
 * Pack §4.4: checkPlay + presigned GET (max 600s, proxy preferred) + media-play audit.
 */
export async function getMediaPlay(
  clubId: ClubId,
  userId: number,
  userRole: Role,
  assetId: number,
  expiresIn = MAX_PLAY_EXPIRES_S,
  annId?: number
): Promise<MediaResult> {
  if (!assetId) {
    return { status: 400, error: "asset_id_required", error_ar: "معرف الوسائط مطلوب" };
  }
  if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > MAX_PLAY_EXPIRES_S) {
    return {
      status: 400,
      error: "invalid_expiry",
      error_ar: `مدة صلاحية رابط التشغيل يجب أن تكون بين 1 و ${MAX_PLAY_EXPIRES_S} ثانية`,
    };
  }

  return withTenant(pool, clubId, async (c) => {
    const ingested = await ingestJobResults(c, clubId, assetId, userId);
    if (!ingested) {
      return { status: 404, error: "not_found", error_ar: "ملف الوسائط غير موجود" };
    }

    const { asset, ready } = ingested;
    const playCheck = await checkPlay(c, clubId, userId, userRole, asset, annId);
    if (!playCheck.allowed) {
      if (playCheck.reason === "clip_rendering_unavailable") {
        return {
          status: 403,
          error: "clip_rendering_unavailable",
          error_ar: "تشغيل المقاطع للاعبين غير متاح حتى تفعيل قص المقاطع الفردية",
        };
      }
      return {
        status: 403,
        error: "forbidden",
        error_ar: "غير مصرح لهذه الصلاحية بتشغيل هذا الفيديو",
      };
    }

    if (asset.kind === "external_link" || asset.kind === "local_unregistered") {
      return {
        status: 400,
        error: "not_playable",
        error_ar: "هذا النوع من الوسائط غير قابل للتشغيل عبر الخادم",
      };
    }

    if (!ready || !asset.storage_key) {
      return {
        status: 409,
        error: "media_not_ready",
        error_ar: "ملف الوسائط لم يكتمل فحصه بعد",
      };
    }

    // Prefer proxy when present; enforce tenant key prefix check on every URL issued
    const playKey = String(asset.proxy_key || asset.storage_key);
    if (!playKey.startsWith(`${clubId}/`) || playKey.includes("..")) {
      return {
        status: 403,
        error: "forbidden",
        error_ar: "مفتاح التخزين خارج نطاق النادي",
      };
    }

    const url = await presignGet(playKey, Math.floor(expiresIn));

    await writeAudit(c, userId, clubId, "media-play", "media_asset", String(assetId), {
      key: playKey,
      expires_in: Math.floor(expiresIn),
      used_proxy: Boolean(asset.proxy_key),
    });

    return {
      status: 200,
      data: {
        asset_id: assetId,
        url,
        expires_in: Math.floor(expiresIn),
        key: playKey,
        used_proxy: Boolean(asset.proxy_key),
      },
    };
  });
}

/**
 * POST /api/media { op: "start", ... }
 * Pack §4.4:
 * - Requires active rights_record
 * - Until CQ008_CLOSED === 'true': only purpose='test' and source='mezzala_owned_test'
 * - Max 20 GB, mime video/*
 * - Keys <club>/<match>/<asset>/original<ext>
 */
export async function startMediaUpload(
  clubId: ClubId,
  userId: number,
  body: {
    match_id: number;
    filename: string;
    mime_type: string;
    bytes: number;
    rights_record_id?: number;
    ext?: string;
  }
): Promise<MediaResult> {
  if (!body.match_id || !body.filename || !body.mime_type || body.bytes === undefined) {
    return {
      status: 400,
      error: "invalid_request",
      error_ar: "معرف المباراة واسم الملف ونوعه وحجمه مطلوبة",
    };
  }

  const mimeStr = String(body.mime_type);
  if (mimeStr.length > 128) {
    return {
      status: 400,
      error: "invalid_mime_type",
      error_ar: "نوع المحتوى طويل جداً (أكثر من 128 حرفاً)",
    };
  }
  if (!mimeStr.toLowerCase().startsWith("video/")) {
    return {
      status: 400,
      error: "invalid_mime_type",
      error_ar: "يُسمح برفع ملفات الفيديو فقط (video/*)",
    };
  }

  const sizeBytes = Number(body.bytes);
  if (!Number.isFinite(sizeBytes) || sizeBytes <= 0 || sizeBytes > MAX_UPLOAD_BYTES) {
    return {
      status: 400,
      error: "file_too_large",
      error_ar: "حجم الملف غير صالح أو يتجاوز الحد الأقصى المسموح (20 جيجابايت)",
    };
  }

  return withTenant(pool, clubId, async (c) => {
    // 1. Match must exist in tenant
    const matchRes = await c.query(
      `SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`,
      [body.match_id, clubId]
    );
    if (matchRes.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    // 2. Active rights_record check (must be active, valid_from <= NOW(), unexpired, same club, same match or club-wide)
    let rightsQuery = `
      SELECT * FROM rights_record
       WHERE club_id = $1
         AND status = 'active'
         AND valid_from <= NOW()
         AND (valid_to IS NULL OR valid_to > NOW())
         AND (match_id = $2 OR match_id IS NULL)
    `;
    const params: any[] = [clubId, body.match_id];
    if (body.rights_record_id) {
      rightsQuery += ` AND id = $3`;
      params.push(body.rights_record_id);
    } else {
      rightsQuery += ` ORDER BY match_id NULLS LAST, id DESC LIMIT 1`;
    }

    const rightsRes = await c.query(rightsQuery, params);
    if (rightsRes.rows.length === 0) {
      return {
        status: 403,
        error: "rights_required",
        error_ar: "لا يوجد سجل حقوق نشر سارٍ لهذه المباراة",
      };
    }
    const rights = rightsRes.rows[0];

    // 3. CQ-008 gate: until CQ008_CLOSED, only purpose='test' and source='mezzala_owned_test'
    const cq008Closed = process.env.CQ008_CLOSED === "true";
    if (!cq008Closed) {
      if (rights.purpose !== "test" || rights.source !== "mezzala_owned_test") {
        return {
          status: 403,
          error: "cq008_restricted",
          error_ar: "مقيد حتى إغلاق CQ-008: يُسمح فقط بسجلات الحقوق ذات الغرض test والمصدر mezzala_owned_test",
        };
      }
    }

    // 4. Insert media_asset row to allocate asset_id
    if (typeof body.filename !== "string" || !body.filename.trim() || (body.ext !== undefined && typeof body.ext !== "string")) {
      return { status: 400, error: "invalid_request", error_ar: "اسم الملف والامتداد يجب أن يكونا نصاً صالحاً" };
    }
    const extRaw = body.ext || (body.filename.includes(".") ? body.filename.slice(body.filename.lastIndexOf(".")) : ".mp4");
    const ext = extRaw.startsWith(".") ? extRaw : `.${extRaw}`;

    const ins = await c.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, mime_type, bytes, upload_state, rights_record_id)
       VALUES ($1, $2, 'original', $3, $4, $5, 'uploading', $6)
       RETURNING id`,
      [clubId, body.match_id, body.filename, body.mime_type, sizeBytes, rights.id]
    );
    const assetId = ins.rows[0].id;
    const key = objectKey(clubId, body.match_id, assetId, ext);

    let uploadId = `local-${assetId}`;
    if (process.env.MZ_STORAGE !== "local") {
      const mp = await startMultipart(clubId, body.match_id, assetId, ext);
      uploadId = mp.uploadId;
    }

    await c.query(
      `UPDATE media_asset
          SET storage_key = $1,
              upload_part_data = $2
        WHERE id = $3 AND club_id = $4`,
      [key, JSON.stringify({ uploadId }), assetId, clubId]
    );

    await writeAudit(c, userId, clubId, "MEDIA_START", "media_asset", String(assetId), {
      match_id: body.match_id,
      key,
      bytes: sizeBytes,
      rights_record_id: rights.id,
    });

    return {
      status: 200,
      data: {
        asset_id: assetId,
        upload_id: uploadId,
        key,
        max_part_expires_s: MAX_PART_EXPIRES_S,
      },
    };
  });
}

/**
 * GET/POST /api/media?op=parts
 * Issues presigned S3 UploadPart URLs for a part range (valid up to 1 hour = 3600s).
 */
export async function getMediaParts(
  clubId: ClubId,
  assetId: number,
  startPart: number,
  endPart: number,
  expiresIn = MAX_PART_EXPIRES_S
): Promise<MediaResult> {
  if (
    !assetId ||
    !Number.isSafeInteger(startPart) ||
    !Number.isSafeInteger(endPart) ||
    startPart < 1 ||
    endPart > 10000 ||
    endPart < startPart ||
    endPart - startPart > 100
  ) {
    return {
      status: 400,
      error: "invalid_part_range",
      error_ar: "نطاق أجزاء الرفع غير صالح (1..10000)",
    };
  }
  if (!Number.isFinite(expiresIn) || expiresIn < 1 || expiresIn > MAX_PART_EXPIRES_S) {
    return {
      status: 400,
      error: "invalid_expiry",
      error_ar: `مدة صلاحية رابط الرفع يجب أن تكون بين 1 و ${MAX_PART_EXPIRES_S} ثانية`,
    };
  }
  const exp = Math.floor(expiresIn);

  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT id, storage_key, upload_state, upload_part_data
         FROM media_asset
        WHERE id = $1 AND club_id = $2`,
      [assetId, clubId]
    );
    if (res.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "ملف الوسائط غير موجود" };
    }
    const asset = res.rows[0];
    if (asset.upload_state !== "uploading" || !asset.storage_key || !asset.upload_part_data?.uploadId) {
      return {
        status: 409,
        error: "not_uploading",
        error_ar: "ملف الوسائط ليس في حالة رفع نشطة",
      };
    }

    const uploadId = String(asset.upload_part_data.uploadId);
    const parts: Array<{ part_number: number; url: string }> = [];
    for (let p = startPart; p <= endPart; p++) {
      const url = await presignPart(clubId, asset.storage_key, uploadId, p, exp);
      parts.push({ part_number: p, url });
    }

    return {
      status: 200,
      data: {
        asset_id: assetId,
        key: asset.storage_key,
        upload_id: uploadId,
        expires_in: exp,
        parts,
      },
    };
  });
}

/**
 * POST /api/media { op: "finish", ... }
 * Completes multipart (if parts supplied), HEADs object to verify declared size,
 * marks upload_state='completed', and enqueues hash, probe, proxy, thumbnails
 * with idempotency keys finish:<asset>:<kind>.
 */
export async function finishMediaUpload(
  clubId: ClubId,
  userId: number,
  body: {
    asset_id: number;
    parts?: Array<{ PartNumber: number; ETag: string }>;
    expected_sha256?: string;
  }
): Promise<MediaResult> {
  if (!body.asset_id) {
    return { status: 400, error: "asset_id_required", error_ar: "معرف الوسائط مطلوب" };
  }

  return withTenant(pool, clubId, async (c) => {
    const res = await c.query(
      `SELECT * FROM media_asset WHERE id = $1 AND club_id = $2 FOR UPDATE`,
      [body.asset_id, clubId]
    );
    if (res.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "ملف الوسائط غير موجود" };
    }
    const asset = res.rows[0];
    if (!asset.storage_key) {
      return { status: 400, error: "invalid_asset", error_ar: "ملف الوسائط لا يملك مفتاح تخزين" };
    }
    if (asset.upload_state === "failed") {
      return {
        status: 409,
        error: "upload_failed",
        error_ar: "لا يمكن إنهاء رفع فاشل، يرجى بدء رفع جديد",
      };
    }

    if (body.parts !== undefined) {
      if (!Array.isArray(body.parts)) {
        return { status: 400, error: "invalid_parts", error_ar: "قائمة الأجزاء غير صالحة" };
      }
      for (const p of body.parts) {
        if (
          !p ||
          !Number.isSafeInteger(p.PartNumber) ||
          p.PartNumber < 1 ||
          p.PartNumber > 10000 ||
          typeof p.ETag !== "string" ||
          p.ETag.length === 0
        ) {
          return {
            status: 400,
            error: "invalid_parts",
            error_ar: "رقم الجزء يجب أن يكون عدداً صحيحاً بين 1 و 10000",
          };
        }
      }
    }

    if (process.env.MZ_STORAGE !== "local") {
      if (body.parts && body.parts.length > 0 && asset.upload_state === "uploading" && asset.upload_part_data?.uploadId) {
        const uploadId = String(asset.upload_part_data.uploadId);
        // Check combined size from listParts (only parts matching submitted manifest) before completing
        try {
          const uploadedParts = await listParts(clubId, asset.storage_key, uploadId);
          const normEtag = (e: string) => e.replace(/^"|"$/g, "");
          const uploadedByNum = new Map(uploadedParts.map((p) => [p.PartNumber, p]));
          let totalPartBytes = 0;
          for (const submitted of body.parts) {
            const match = uploadedByNum.get(submitted.PartNumber);
            if (match && normEtag(match.ETag) === normEtag(submitted.ETag)) {
              totalPartBytes += match.Size || 0;
            }
          }
          if (totalPartBytes > MAX_UPLOAD_BYTES) {
            return {
              status: 400,
              error: "file_too_large",
              error_ar: "الحجم الإجمالي للأجزاء يتجاوز الحد الأقصى 20 جيجابايت",
            };
          }
        } catch (err: any) {
          if (err?.name !== "NoSuchUpload" && err?.Code !== "NoSuchUpload") {
            return {
              status: 503,
              error: "storage_unavailable",
              error_ar: "خدمة التخزين غير متاحة مؤقتاً، يرجى إعادة المحاولة",
            };
          }
        }

        try {
          await completeMultipart(clubId, asset.storage_key, uploadId, body.parts);
        } catch (err: any) {
          if (err?.name !== "NoSuchUpload" && err?.Code !== "NoSuchUpload") {
            return {
              status: 503,
              error: "storage_unavailable",
              error_ar: "خدمة التخزين غير متاحة مؤقتاً، يرجى إعادة المحاولة",
            };
          }
          // NoSuchUpload: fall through to head() check below
        }
      }

      let headMeta;
      try {
        headMeta = await head(asset.storage_key);
      } catch {
        return {
          status: 400,
          error: "object_not_found",
          error_ar: "لم يتم العثور على الملف المرفوع في التخزين",
        };
      }

      if (headMeta.contentLength > MAX_UPLOAD_BYTES) {
        return {
          status: 400,
          error: "file_too_large",
          error_ar: "حجم الملف يتجاوز الحد الأقصى 20 جيجابايت",
        };
      }

      if (asset.bytes !== null && headMeta.contentLength !== Number(asset.bytes)) {
        await c.query(
          `UPDATE media_asset SET upload_state = 'failed' WHERE id = $1 AND club_id = $2 AND upload_state = 'uploading'`,
          [asset.id, clubId]
        );
        await writeAudit(c, userId, clubId, "MEDIA_SIZE_MISMATCH", "media_asset", String(asset.id), {
          expected_bytes: Number(asset.bytes),
          actual_bytes: headMeta.contentLength,
        });
        return {
          status: 400,
          error: "size_mismatch",
          error_ar: "حجم الملف المرفوع لا يطابق الحجم المعلن",
        };
      }
    }

    const assetRef = String(asset.id);
    const hashJob = await enqueue(
      clubId,
      "hash",
      assetRef,
      { key: asset.storage_key, expected_sha256: body.expected_sha256 },
      `finish:${assetRef}:hash`
    );
    if (body.expected_sha256) {
      const normExpected = body.expected_sha256.trim().toLowerCase();
      const jobExpected =
        typeof hashJob.payload?.expected_sha256 === "string"
          ? hashJob.payload.expected_sha256.trim().toLowerCase()
          : null;
      const jobResultSha =
        hashJob.status === "succeeded" && typeof hashJob.result?.sha256 === "string"
          ? hashJob.result.sha256.trim().toLowerCase()
          : null;
      if ((jobExpected && jobExpected !== normExpected) || (jobResultSha && jobResultSha !== normExpected)) {
        return {
          status: 409,
          error: "checksum_mismatch",
          error_ar: "قيمة التحقق SHA-256 لا تطابق الطلب السابق أو نتيجة الفحص",
        };
      }
    }
    const probeJob = await enqueue(
      clubId,
      "probe",
      assetRef,
      { key: asset.storage_key },
      `finish:${assetRef}:probe`
    );
    const proxyJob = await enqueue(
      clubId,
      "proxy",
      assetRef,
      { key: asset.storage_key },
      `finish:${assetRef}:proxy`
    );
    const thumbsJob = await enqueue(
      clubId,
      "thumbnails",
      assetRef,
      { key: asset.storage_key },
      `finish:${assetRef}:thumbnails`
    );

    if (asset.upload_state === "uploading") {
      const upd = await c.query(
        `UPDATE media_asset SET upload_state = 'completed' WHERE id = $1 AND club_id = $2 AND upload_state = 'uploading'`,
        [asset.id, clubId]
      );
      if (upd.rowCount === 0) {
        return {
          status: 409,
          error: "upload_failed",
          error_ar: "لا يمكن إنهاء رفع فاشل، يرجى بدء رفع جديد",
        };
      }
    }

    await writeAudit(c, userId, clubId, "MEDIA_FINISH", "media_asset", String(asset.id), {
      key: asset.storage_key,
      expected_sha256: body.expected_sha256 ?? null,
    });

    return {
      status: 200,
      data: {
        asset_id: asset.id,
        upload_state: "completed",
        jobs: {
          hash: hashJob.id,
          probe: probeJob.id,
          proxy: proxyJob.id,
          thumbnails: thumbsJob.id,
        },
      },
    };
  });
}

/**
 * POST /api/media { op: "link", match_id, url, filename? }
 * Pack §4.4 (store.ts:356-381): registers an external_link.
 * Never satisfies pass.open media precondition.
 */
export async function linkMedia(
  clubId: ClubId,
  userId: number,
  body: { match_id: number; url: string; filename?: string }
): Promise<MediaResult> {
  if (!body.match_id || !body.url) {
    return { status: 400, error: "invalid_request", error_ar: "معرف المباراة والرابط مطلوبان" };
  }
  if (typeof body.url !== "string" || body.url.length > 2048) {
    return {
      status: 400,
      error: "invalid_url",
      error_ar: "طول الرابط يتجاوز الحد الأقصى (2048 حرفاً)",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(body.url);
    if (!["http:", "https:"].includes(parsed.protocol)) throw new Error("bad scheme");
  } catch {
    return { status: 400, error: "invalid_url", error_ar: "الرابط الخارجي غير صالح" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mCheck = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`, [body.match_id, clubId]);
    if (mCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const filename = body.filename || parsed.hostname || "external_link";
    const res = await c.query(
      `INSERT INTO media_asset (club_id, match_id, kind, url, filename, upload_state)
       VALUES ($1, $2, 'external_link', $3, $4, 'completed')
       RETURNING *`,
      [clubId, body.match_id, body.url, filename]
    );
    await writeAudit(c, userId, clubId, "MEDIA_LINK", "media_asset", String(res.rows[0].id), {
      match_id: body.match_id,
      url: body.url,
    });
    return { status: 200, data: { asset: res.rows[0] } };
  });
}

/**
 * POST /api/media { op: "local", match_id, filename }
 * Pack §4.4 (store.ts:356-381): registers a local_unregistered file.
 * Never satisfies pass.open media precondition.
 */
export async function localMedia(
  clubId: ClubId,
  userId: number,
  body: { match_id: number; filename: string }
): Promise<MediaResult> {
  if (!body.match_id || !body.filename) {
    return { status: 400, error: "invalid_request", error_ar: "معرف المباراة واسم الملف مطلوبان" };
  }

  return withTenant(pool, clubId, async (c) => {
    const mCheck = await c.query(`SELECT id FROM tg_match WHERE id = $1 AND club_id = $2`, [body.match_id, clubId]);
    if (mCheck.rows.length === 0) {
      return { status: 404, error: "not_found", error_ar: "المباراة غير موجودة" };
    }

    const res = await c.query(
      `INSERT INTO media_asset (club_id, match_id, kind, filename, upload_state)
       VALUES ($1, $2, 'local_unregistered', $3, 'completed')
       RETURNING *`,
      [clubId, body.match_id, body.filename]
    );
    await writeAudit(c, userId, clubId, "MEDIA_LOCAL", "media_asset", String(res.rows[0].id), {
      match_id: body.match_id,
      filename: body.filename,
    });
    return { status: 200, data: { asset: res.rows[0] } };
  });
}
