#!/usr/bin/env node
/**
 * scripts/media-flow-check.mjs
 * Real HTTP end-to-end acceptance check for Phase 5 (/api/media + worker + MinIO + tagging):
 *
 * 1. Generate a 20s synthetic MP4 video with ffmpeg (via WSL/host ffmpeg or worker container)
 * 2. Create match + active CQ-008 test rights_record ('test', 'mezzala_owned_test') + lineup/minors/sync
 * 3. POST /api/media op=start -> GET op=parts -> PUT part to MinIO -> POST op=finish
 * 4. Poll GET /api/media?op=status until worker completes hash, probe, proxy, thumbnails -> ready === true
 * 5. GET /api/media?op=play -> verify proxy_key preferred -> HTTP Range request returns 206 Partial Content
 * 6. Request short-expiry play URL (expires_in=2) -> wait 3s -> fetch returns 403 Forbidden
 * 7. pass.open succeeds on the ready media asset; annotate refuses a capture time after video duration (400)
 * 8. Clean up all DB fixtures and all MinIO objects created; assert 56-table row counts & test bucket objects unchanged.
 */

import "./load-test-env.mjs";
import { readFileSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { ListObjectsV2Command, DeleteObjectsCommand, AbortMultipartUploadCommand } from "@aws-sdk/client-s3";
import { getS3Client } from "../lib/storage/s3.ts";
import { assertNoDebris, getTableCounts } from "./db-baseline-check.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3601";
const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER, max: 2 });

function assertCountsMatch(before, after) {
  const diffs = [];
  for (const table of Object.keys(before)) {
    if (before[table] !== after[table]) {
      diffs.push(`${table}: before=${before[table]}, after=${after[table]} (diff: ${after[table] - before[table]})`);
    }
  }
  if (diffs.length > 0) {
    throw new Error(`Database row counts differed after media-flow-check run!\n  ${diffs.join("\n  ")}`);
  }
}

async function listBucketKeys(client, bucket) {
  const keys = [];
  let token;
  do {
    const res = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
    for (const obj of res.Contents || []) {
      if (obj.Key) keys.push(obj.Key);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return keys.sort();
}

async function loginAs(email, password = "Password123!") {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  if (res.status !== 200) throw new Error(`Login failed for ${email}: ${res.status}`);
  return res.headers.get("set-cookie")?.split(";")[0] || "";
}

async function postJson(url, cookie, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      Cookie: cookie,
      "Content-Type": "application/json",
      Origin: BASE_URL,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, data: await res.json().catch(() => null) };
}

async function getJson(url, cookie, signal) {
  const res = await fetch(url, { headers: { Cookie: cookie }, signal });
  return { status: res.status, data: await res.json().catch(() => null) };
}

function generateTestVideo(outPath) {
  // Generate 20s 320x240 MP4 via ffmpeg inside the running mezzala-worker-test container
  const dockerCmd = process.platform === "win32" ? "wsl docker" : "docker";
  const wslOut = "/tmp/mz_media_flow_test_20s.mp4";
  execSync(
    `${dockerCmd} exec mezzala-worker-test ffmpeg -y -f lavfi -i testsrc=duration=20:size=320x240:rate=25 -f lavfi -i sine=frequency=440:duration=20 -c:v libx264 -preset ultrafast -c:a aac -movflags +faststart ${wslOut}`,
    { stdio: "pipe" }
  );
  const buf = execSync(`${dockerCmd} exec mezzala-worker-test cat ${wslOut}`, { maxBuffer: 50 * 1024 * 1024 });
  writeFileSync(outPath, buf);
  execSync(`${dockerCmd} exec mezzala-worker-test rm -f ${wslOut}`, { stdio: "pipe" });
}

async function run() {
  console.log("=== Running media-flow-check.mjs (Phase 5 Real HTTP + Worker + MinIO) ===");

  const ownerClient = await ownerPool.connect();
  const { client: s3Client, bucket } = getS3Client();
  let countsBefore;
  let bucketKeysBefore = [];
  let bucketSnapshotOk = false;
  let sessionSnapshotOk = false;
  let maxAuditId;
  let initialTokens = [];
  let startedUpload = null;
  const tmpVideo = path.join(os.tmpdir(), `mz_test_20s_${Date.now()}.mp4`);
  let createdMatchId = null;

  try {
    countsBefore = await getTableCounts(ownerClient);
    assertNoDebris(countsBefore);
    bucketKeysBefore = await listBucketKeys(s3Client, bucket);
    bucketSnapshotOk = true;

    const auditRes = await ownerClient.query("SELECT COALESCE(MAX(id), 0) AS max FROM audit_log");
    maxAuditId = Number(auditRes.rows[0].max);
    const sessRes = await ownerClient.query("SELECT token_hash FROM sessions");
    initialTokens = sessRes.rows.map((r) => r.token_hash);
    sessionSnapshotOk = true;

    // 1. Generate 20s video with ffmpeg
    console.log("-> 1. Generating 20s MP4 video with ffmpeg...");
    generateTestVideo(tmpVideo);
    const videoBuf = readFileSync(tmpVideo);
    const expectedSha256 = createHash("sha256").update(videoBuf).digest("hex");
    console.log(`   [PASS] Generated 20s MP4 (${videoBuf.length} bytes, sha256=${expectedSha256.slice(0, 12)}...)`);

    const qaCookie = await loginAs("qalead@mezzala.test");
    const annCookie = await loginAs("annotator1@mezzala.test");

    // 2. Setup match + CQ-008 test rights_record + lineup/minors/sync
    await ownerClient.query("SET session_replication_role = replica;");
    const mRes = await ownerClient.query(
      `INSERT INTO tg_match (club_id, code, match_date, competition)
       VALUES ('GCLUB', 'MEDIA_FLOW_20S_MATCH', '2026-11-27', 'Media Flow Cup') RETURNING id`
    );
    createdMatchId = mRes.rows[0].id;
    await ownerClient.query(
      `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
       VALUES ('GCLUB', $1, 'mezzala_owned_test', 'test', 'active')`,
      [createdMatchId]
    );
    await ownerClient.query("SET session_replication_role = DEFAULT;");

    // 3. start -> parts -> upload -> finish
    console.log("-> 2. Running start -> parts -> PUT -> finish...");
    const startRes = await postJson(`${BASE_URL}/api/media`, qaCookie, {
      op: "start",
      match_id: createdMatchId,
      filename: "test_20s.mp4",
      mime_type: "video/mp4",
      bytes: videoBuf.length,
    });
    if (startRes.status !== 200) throw new Error(`start failed: ${JSON.stringify(startRes)}`);
    const { asset_id, key, upload_id } = startRes.data;
    startedUpload = { key, uploadId: upload_id, finished: false };

    const partsRes = await getJson(`${BASE_URL}/api/media?op=parts&asset_id=${asset_id}&start_part=1&end_part=1`, qaCookie);
    if (partsRes.status !== 200 || !partsRes.data.parts?.[0]?.url) {
      throw new Error(`parts failed: ${JSON.stringify(partsRes)}`);
    }
    const putRes = await fetch(partsRes.data.parts[0].url, { method: "PUT", body: videoBuf });
    if (!putRes.ok) throw new Error(`S3 part PUT failed: ${putRes.status}`);
    const etag = putRes.headers.get("etag");

    const finRes = await postJson(`${BASE_URL}/api/media`, qaCookie, {
      op: "finish",
      asset_id,
      parts: [{ PartNumber: 1, ETag: etag }],
      expected_sha256: expectedSha256,
    });
    if (finRes.status !== 200) throw new Error(`finish failed: ${JSON.stringify(finRes)}`);
    startedUpload.finished = true;
    console.log(`   [PASS] Uploaded & finished asset_id=${asset_id}, key=${key}`);

    // 4. Poll status until worker finishes hash, probe, proxy, thumbnails -> ready
    console.log("-> 3. Polling status for worker completion (hash, probe, proxy, thumbnails)...");
    let readyData = null;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      const remainingMs = Math.max(1000, deadline - Date.now());
      const st = await getJson(
        `${BASE_URL}/api/media?op=status&asset_id=${asset_id}`,
        qaCookie,
        AbortSignal.timeout(remainingMs)
      );
      if (st.status !== 200) throw new Error(`status failed: ${JSON.stringify(st)}`);
      const jobs = st.data.jobs || [];
      const allFourDone = ["hash", "probe", "proxy", "thumbnails"].every(
        (k) => jobs.find((j) => j.kind === k)?.status === "succeeded"
      );
      if (st.data.ready && allFourDone) {
        readyData = st.data;
        break;
      }
      const failed = jobs.find((j) => j.status === "failed");
      if (failed) throw new Error(`Worker job ${failed.kind} failed: ${failed.last_error}`);
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!readyData) throw new Error("Timed out waiting for media worker to finish jobs");
    console.log(
      `   [PASS] Worker ready! duration_ms=${readyData.asset.duration_ms}, proxy_key=${readyData.asset.proxy_key}, derivatives=${readyData.derivatives.length}`
    );

    // 5. Play URL fetched with Range request -> 206 Partial Content
    console.log("-> 4. Fetching play URL with Range header (expect 206)...");
    const playRes = await getJson(`${BASE_URL}/api/media?op=play&asset_id=${asset_id}`, qaCookie);
    if (playRes.status !== 200 || !playRes.data.used_proxy) {
      throw new Error(`play failed or did not prefer proxy: ${JSON.stringify(playRes)}`);
    }
    const rangeRes = await fetch(playRes.data.url, { headers: { Range: "bytes=0-1023" } });
    if (rangeRes.status !== 206) {
      throw new Error(`Expected 206 Partial Content on Range request, got ${rangeRes.status}`);
    }
    console.log("   [PASS] Play URL returned 206 Partial Content (proxy preferred)");

    // 5b. Verify media-play audit row contains NO URL, signature, or token
    const playAudit = await ownerClient.query(
      `SELECT action, entity, entity_id, payload FROM audit_log
        WHERE club_id = 'GCLUB' AND action = 'media-play' AND entity_id = $1
        ORDER BY id DESC LIMIT 1`,
      [String(asset_id)]
    );
    if (playAudit.rows.length === 0) throw new Error("Missing media-play audit_log row");
    const auditPayloadStr = JSON.stringify(playAudit.rows[0].payload || {});
    if (/https?:\/\/|X-Amz-|Signature=|AWSAccessKeyId|token/i.test(auditPayloadStr)) {
      throw new Error(`media-play audit row leaked URL/signature/token: ${auditPayloadStr}`);
    }
    console.log(`   [PASS] media-play audit payload clean (no URL/signature/token): ${auditPayloadStr}`);

    // 6. Short test expiry -> 403 after expiry
    console.log("-> 5. Verifying presigned URL expiry -> 403...");
    const shortPlay = await getJson(`${BASE_URL}/api/media?op=play&asset_id=${asset_id}&expires_in=2`, qaCookie);
    if (shortPlay.status !== 200) throw new Error(`short play failed: ${JSON.stringify(shortPlay)}`);
    await new Promise((r) => setTimeout(r, 3100));
    const expiredRes = await fetch(shortPlay.data.url);
    if (expiredRes.status !== 403) {
      throw new Error(`Expected 403 Forbidden after URL expiry, got ${expiredRes.status}`);
    }
    console.log("   [PASS] Expired presigned URL returned 403 Forbidden");

    // 7. pass.open succeeds on ready asset; annotate refuses capture time after video's end
    console.log("-> 6. Verifying pass.open succeeds & annotate refuses video_ms > duration_ms...");
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, { op: "minors.set", match_id: createdMatchId, side: "own", status: "none" });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, { op: "minors.set", match_id: createdMatchId, side: "opp", status: "none" });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, {
      op: "lineup.save",
      match_id: createdMatchId,
      side: "own",
      expected_version: 0,
      players: [{ shirt: 10, label: "Ten", player_key: "TEN_10", starter: true }],
    });
    await postJson(`${BASE_URL}/api/tagging`, qaCookie, {
      op: "sync.save",
      match_id: createdMatchId,
      expected_version: 0,
      anchors: [{ period: 1, kind: "kickoff", video_ms: 0, period_ms: 0 }],
    });

    const openPass = await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "pass.open",
      match_id: createdMatchId,
      purpose: "primary",
    });
    if (openPass.status !== 200) throw new Error(`pass.open failed: ${JSON.stringify(openPass)}`);

    const pastEnd = await postJson(`${BASE_URL}/api/tagging`, annCookie, {
      op: "annotate",
      pass_id: openPass.data.pass.id,
      client_op_id: `MEDIA_FLOW_PAST_${Date.now()}`,
      term_code: "pass",
      side: "own",
      video_ms: Number(readyData.asset.duration_ms) + 5000,
      shirt: 10,
      qualifiers: { outcome: "completed" },
      participants: { intended_recipient: "TEN_10" },
    });
    if (pastEnd.status !== 400 || pastEnd.data?.error !== "capture_after_video_end") {
      throw new Error(`Expected 400 capture_after_video_end for video_ms after video end, got ${JSON.stringify(pastEnd)}`);
    }
    console.log(`   [PASS] pass.open succeeded; annotate at video_ms > duration_ms refused (${pastEnd.data.error})`);
    console.log("\nALL media-flow-check.mjs CHECKS PASSED!");
  } finally {
    try { unlinkSync(tmpVideo); } catch {}
    console.log("\n-> Cleaning up DB fixtures and test bucket objects...");
    try {
      try {
        await ownerClient.query("SET session_replication_role = replica;");
        if (createdMatchId) {
          await ownerClient.query("DELETE FROM tagging_pass WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM tg_match_status WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM tg_lineup WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM tg_minors WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)", [createdMatchId]);
          await ownerClient.query("DELETE FROM sync_set WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM media_derivative WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = $1)", [createdMatchId]);
          await ownerClient.query("DELETE FROM media_job WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = $1)", [createdMatchId]);
          await ownerClient.query("DELETE FROM media_asset WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM rights_record WHERE match_id = $1", [createdMatchId]);
          await ownerClient.query("DELETE FROM tg_match WHERE id = $1", [createdMatchId]);
        }
        if (maxAuditId !== undefined) await ownerClient.query("DELETE FROM audit_log WHERE id > $1", [maxAuditId]);
        if (sessionSnapshotOk) {
          if (initialTokens.length > 0) {
            await ownerClient.query("DELETE FROM sessions WHERE token_hash != ALL($1::text[])", [initialTokens]);
          } else {
            await ownerClient.query("DELETE FROM sessions");
          }
        }
        await ownerClient.query("SET session_replication_role = DEFAULT;");
      } catch (e) {
        console.error("DB cleanup error:", e.message);
      }

      if (startedUpload && !startedUpload.finished && startedUpload.uploadId) {
        try {
          await s3Client.send(
            new AbortMultipartUploadCommand({
              Bucket: bucket,
              Key: startedUpload.key,
              UploadId: startedUpload.uploadId,
            })
          );
        } catch {}
      }

      // Delete any new objects in test bucket (only if baseline snapshot succeeded)
      if (bucketSnapshotOk) {
        const bucketKeysAfter = await listBucketKeys(s3Client, bucket);
        const addedKeys = bucketKeysAfter.filter((k) => !bucketKeysBefore.includes(k));
        if (addedKeys.length > 0) {
          await s3Client.send(
            new DeleteObjectsCommand({
              Bucket: bucket,
              Delete: { Objects: addedKeys.map((Key) => ({ Key })) },
            })
          );
        }
        const finalKeys = await listBucketKeys(s3Client, bucket);
        if (JSON.stringify(finalKeys) !== JSON.stringify(bucketKeysBefore)) {
          throw new Error(`Test bucket objects differed after cleanup! before=${bucketKeysBefore.length}, after=${finalKeys.length}`);
        }
        console.log(`   [PASS] Test bucket (${bucket}) objects unchanged (${finalKeys.length} objects)`);
      }

      if (countsBefore) {
        const countsAfter = await getTableCounts(ownerClient);
        assertCountsMatch(countsBefore, countsAfter);
        console.log(`   [PASS] Table row counts before and after are IDENTICAL across all ${Object.keys(countsBefore).length} tables`);
      }
    } finally {
      ownerClient.release();
      await ownerPool.end();
    }
  }
}

run().catch(async (err) => {
  console.error("FAIL:", err.stack || err);
  await ownerPool.end().catch(() => {});
  process.exit(1);
});
