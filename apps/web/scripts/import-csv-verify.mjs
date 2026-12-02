// apps/web/scripts/import-csv-verify.mjs
/**
 * Upgraded Standalone End-to-End CSV Import, Batch Ingestion, QA, Freeze & Tactical Aggregation Script
 *
 * Exercises the full MEZZALA backend pipeline against the isolated test server
 * (`http://localhost:3601` / `mezzala_test`, tenant `TEST-000` ONLY — never touches `GCLUB`):
 *   1. RFC-4180 CSV parsing with automatic Lineup (`shirt`, `name`, `position_code`) and
 *      Formation (`4-3-3`) extraction.
 *   2. Full tactical & spatial qualifier/context preservation + folding of `Dispossessed`
 *      and `Foul Won` into preceding same-player `Carry` / `take_on` events.
 *   3. High-throughput single-transaction ingestion via `POST /api/tagging` `op: "annotate.batch"`,
 *      benchmarking ingestion latency & throughput while validating `derive()`, `toCanon()`,
 *      and player-on-pitch rules.
 *   4. QA review (`decide=accept`), `counting_assign`, `sign`, and `freeze`.
 *   5. Comprehensive Team Summary, Tactical Progression & Penetration, and Per-Player
 *      Leaderboard computed strictly from the frozen `event_snapshot` revisions, exported
 *      to `apps/web/exports/csv-verify-summary.json` and persisted in `analysis_run`.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import pg from "pg";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "../..");

function loadEnvFile(envPath) {
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

loadEnvFile(path.join(WEB_ROOT, ".env.test.local"));

const BASE_URL = process.env.TEST_BASE_URL || "http://localhost:3601";
const CLUB_ID = "TEST-000";
const MATCH_CODE = "CSV-VERIFY-MATCH";
const CSV_PATH = path.resolve(
  REPO_ROOT,
  "docs",
  "G_Club_Levels_Fc_20261122_Eyad_Jinno 1st.csv"
);
const EXPORT_PATH = path.join(WEB_ROOT, "exports", "csv-verify-summary.json");

const PITCH_LENGTH = 105;
const PITCH_WIDTH = 68;
const SRC_PITCH_LENGTH = 120;
const SRC_PITCH_WIDTH = 80;
const KICKOFF_1H_VIDEO_MS = 10_000;
const KICKOFF_2H_VIDEO_MS = 3_000_000;
const MEDIA_DURATION_MS = 6_000_000;
const FOLD_WINDOW_MS = 15_000;

// Safety guard: strictly require mezzala_test
const DB_URL_APP = process.env.DATABASE_URL;
const DB_URL_OWNER = process.env.DATABASE_URL_OWNER;
if (!DB_URL_APP || !/\/mezzala_test(\?|$)/.test(DB_URL_APP)) {
  throw new Error(`SAFETY ABORT: DATABASE_URL must target /mezzala_test (got: ${DB_URL_APP})`);
}
if (!DB_URL_OWNER || !/\/mezzala_test(\?|$)/.test(DB_URL_OWNER)) {
  throw new Error(`SAFETY ABORT: DATABASE_URL_OWNER must target /mezzala_test (got: ${DB_URL_OWNER})`);
}

// ── Pure Helpers ─────────────────────────────────────────────────────────────

function roundNum(v, decimals = 3) {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

function pct(part, total) {
  return total > 0 ? roundNum((part / total) * 100, 2) : 0;
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function toCanon(x, y, direction) {
  if (direction === "right_to_left") {
    return { x: roundNum(PITCH_LENGTH - x), y: roundNum(PITCH_WIDTH - y) };
  }
  return { x: roundNum(x), y: roundNum(y) };
}

function scaleCoord(rawX, rawY) {
  const x = parseFloat(rawX);
  const y = parseFloat(rawY);
  if (Number.isNaN(x) || Number.isNaN(y)) return null;
  return {
    x: roundNum(clamp((x / SRC_PITCH_LENGTH) * PITCH_LENGTH, 0, PITCH_LENGTH)),
    y: roundNum(clamp((y / SRC_PITCH_WIDTH) * PITCH_WIDTH, 0, PITCH_WIDTH)),
  };
}

function parseBool(raw) {
  const s = String(raw || "").trim().toLowerCase();
  return s === "true" || s === "yes" || s === "1";
}

function parseOptNum(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "-") return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

function parseOptStr(raw) {
  const s = String(raw || "").trim();
  return !s || s === "-" ? null : s;
}

function parseCsvRfc4180(text) {
  const rows = [];
  let row = [];
  let field = "";
  let inQuotes = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        // ignore CR
      } else if (ch === "\n") {
        row.push(field);
        rows.push(row);
        row = [];
        field = "";
      } else {
        field += ch;
      }
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.length > 1 || (r.length === 1 && r[0].trim() !== ""));
}

/**
 * Parse RFC-4180 Lineup column:
 * "11 players: 34. ABDEL-RAHMAN NAFAD (GK) [Goalkeeper], 7. SEIF AHMED (RB) [Right-Back], ..."
 */
function parseLineupString(rawLineup) {
  const s = String(rawLineup || "").trim();
  if (!s || s === "-") return [];
  const body = s.replace(/^\d+\s+players:\s*/i, "");
  const entries = body.split(",").map((e) => e.trim()).filter(Boolean);
  const players = [];
  for (const entry of entries) {
    const m = entry.match(/^(\d+)\.\s+(.+?)\s+\(([^)]+)\)(?:\s+\[([^\]]+)\])?$/);
    if (m) {
      const shirt = Number(m[1]);
      const name = m[2].trim();
      const position_code = m[3].trim();
      const role_label = m[4] ? m[4].trim() : position_code;
      players.push({
        shirt,
        name,
        player_key: `OWN_${shirt}`,
        position_code,
        role_label,
      });
    }
  }
  return players;
}

function parseHmsToMs(ts) {
  const m = String(ts || "").trim().match(/^(\d+):(\d{2}):(\d{2})(?:\.(\d+))?$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  const sec = Number(m[3]);
  const frac = m[4] ? Number(`0.${m[4]}`) * 1000 : 0;
  return Math.round((h * 3600 + min * 60 + sec) * 1000 + frac);
}

function parseDurationMs(dur) {
  const raw = String(dur || "").trim();
  if (!raw || raw === "-") return { ms: null, corrupt: false };
  const m = raw.match(/^(\d+):(\d{2})(?:\.(\d+))?$/);
  if (!m) return { ms: null, corrupt: true };
  const min = Number(m[1]);
  const sec = Number(m[2]);
  const frac = m[3] ? Number(`0.${m[3]}`) * 1000 : 0;
  const totalMs = Math.round((min * 60 + sec) * 1000 + frac);
  if (!Number.isFinite(totalMs) || totalMs <= 0 || totalMs > 120_000) {
    return { ms: null, corrupt: true };
  }
  return { ms: totalMs, corrupt: false };
}

function parsePlayer(raw) {
  const s = String(raw || "").trim();
  if (!s || s === "-") return null;
  const m = s.match(/^(\d+)\.\s*(.+)$/);
  if (!m) return null;
  const shirt = Number(m[1]);
  const name = m[2].trim();
  return { shirt, name, player_key: `OWN_${shirt}` };
}

function mapBodyPart(raw) {
  switch (String(raw || "").trim()) {
    case "Right Foot":
      return "right_foot";
    case "Left Foot":
      return "left_foot";
    case "Head":
      return "head";
    case "Both Hand":
    case "Both Hands":
    case "Chest":
      return "other";
    default:
      return null;
  }
}

function mapRestart(raw) {
  switch (String(raw || "").trim()) {
    case "Throw-in":
      return "throw_in";
    case "Corner":
      return "corner";
    case "Free Kick":
      return "free_kick";
    case "Goal Kick":
      return "goal_kick";
    case "Kick Off":
      return "kick_off";
    case "Open Play":
    case "-":
    case "":
    default:
      return "none";
  }
}

function mapPassOutcome(raw) {
  switch (String(raw || "").trim()) {
    case "Complete":
      return "completed";
    case "Incomplete":
      return "incomplete";
    case "Out":
      return "out";
    case "Offside":
      return "offside";
    default:
      return "unknown";
  }
}

function mapShotOutcome(raw) {
  switch (String(raw || "").trim()) {
    case "Goal":
      return "goal";
    case "Saved":
      return "saved";
    case "Blocked":
      return "blocked";
    case "Offtarget":
    case "Off Target":
      return "off_target";
    case "Woodwork":
    case "Post":
      return "woodwork";
    default:
      return "unknown";
  }
}

// ── CSV Parsing, Lineup Extraction, Tactical Mapping & Folding ───────────────

const UNMAPPED_REASONS = {
  "Half Start": "Match clock/sync marker — represented via sync_anchor, not a canonical event term",
  Dispossessed: "Standalone dispossession with no immediately preceding Carry/take_on to fold into",
  "Foul Won": "Standalone Foul Won with no immediately preceding Carry/take_on to fold into",
  "Dribbled Past": "mz-pilot-v0.1 models dribbles on the attacker (take_on + participant:opponent)",
  Offside: "mz-pilot-v0.1 models offside as pass.outcome='offside', not a standalone event",
};

function parseAndMapCsv(csvPath) {
  const rawText = fs.readFileSync(csvPath, "utf8");
  const matrix = parseCsvRfc4180(rawText);
  const headers = matrix[0];
  const rows = matrix.slice(1).map((r, idx) => {
    const obj = {};
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = (r[i] ?? "").trim();
    }
    obj.__rowNum = idx + 2;
    return obj;
  });

  // Auto-extract Lineup & Formation from RFC-4180 parsed fields
  const lineupRow = rows.find((r) => r["Lineup"] && r["Lineup"] !== "-");
  const formationRow = rows.find((r) => r["Formation"] && r["Formation"] !== "-");
  const formation = formationRow ? formationRow["Formation"] : "unknown";
  const lineupPlayers = lineupRow ? parseLineupString(lineupRow["Lineup"]) : [];
  const playersMap = new Map(lineupPlayers.map((p) => [p.shirt, p]));

  // Ensure any player referenced in rows is also captured
  for (const r of rows) {
    for (const col of ["Player", "Player Receiver"]) {
      const p = parsePlayer(r[col]);
      if (p && !playersMap.has(p.shirt)) {
        playersMap.set(p.shirt, {
          ...p,
          position_code: parseOptStr(r["Player Tactical Position"]) || "UNK",
          role_label: parseOptStr(r["Player Tactical Position"]) || "UNK",
        });
      }
    }
  }

  const mappedEvents = [];
  const unmappedCounts = {};
  const foldedCounts = { Dispossessed: 0, "Foul Won": 0 };
  const coercions = {
    coords_scaled_120x80_to_105x68: 0,
    pass_missing_start_coord_from_end: 0,
    pass_missing_intended_recipient_to_UNKNOWN: 0,
    press_corrupt_or_missing_duration_to_3000ms: 0,
    opponent_participant_coerced_to_OPP_UNKNOWN: 0,
    clearance_missing_body_part_to_other: 0,
    clearance_missing_ball_outcome_to_out: 0,
    miscontrol_missing_ball_outcome_to_loose: 0,
    block_missing_blocked_to_unknown: 0,
    block_missing_ball_outcome_to_loose: 0,
  };

  for (const r of rows) {
    const et = r["Event Type"];
    const period = r["Half"] === "2nd Half" ? 2 : 1;
    const attackDir = period === 1 ? "left_to_right" : "right_to_left";
    const periodOffsetMs = parseHmsToMs(r["Timestamp"]) ?? 0;
    const baseKickoff = period === 1 ? KICKOFF_1H_VIDEO_MS : KICKOFF_2H_VIDEO_MS;
    const video_ms = baseKickoff + periodOffsetMs;
    const side = r["Team"] === "Levels Fc" ? "opp" : "own";
    const actor = parsePlayer(r["Player"]);

    // Fold Dispossessed / Foul Won into immediately preceding Carry or take_on by same player
    if (et === "Dispossessed" || et === "Foul Won") {
      const prev = mappedEvents.length > 0 ? mappedEvents[mappedEvents.length - 1] : null;
      const dt = prev ? video_ms - prev.payload.video_ms : Infinity;
      const samePlayer = prev && actor && prev.payload.player_key === actor.player_key;
      if (
        samePlayer &&
        dt >= 0 &&
        dt <= FOLD_WINDOW_MS &&
        (prev.payload.term_code === "carry" || prev.payload.term_code === "take_on")
      ) {
        const foldKind = et === "Dispossessed" ? "dispossessed" : "foul_won";
        if (prev.payload.term_code === "take_on") {
          prev.payload.qualifiers.outcome = foldKind;
        }
        prev.payload.context.ended_by = foldKind;
        prev.payload.context.folded_events = [
          ...(prev.payload.context.folded_events || []),
          { csv_id: r["ID"], csv_row: r.__rowNum, event_type: et, video_ms },
        ];
        foldedCounts[et]++;
        continue;
      }
      unmappedCounts[et] = (unmappedCounts[et] || 0) + 1;
      continue;
    }

    if (et === "Half Start" || et === "Dribbled Past" || et === "Offside") {
      unmappedCounts[et] = (unmappedCounts[et] || 0) + 1;
      continue;
    }

    const startPt = scaleCoord(r["Start X"], r["Start Y"]);
    const endPt = scaleCoord(r["End X"], r["End Y"]);
    const fieldPt = scaleCoord(r["Field Location X"], r["Field Location Y"]);
    if (startPt || endPt || fieldPt) {
      coercions.coords_scaled_120x80_to_105x68++;
    }

    const receiver = parsePlayer(r["Player Receiver"]);
    const playerMeta = actor ? playersMap.get(actor.shirt) : null;

    // Preserve ALL rich tactical & spatial fields in context
    const baseContext = {
      entry_frame: "diagram",
      source_csv_id: r["ID"] || String(r.__rowNum),
      csv_event_type: et,
      csv_row: r.__rowNum,
      formation,
      tactical_position: playerMeta?.position_code || parseOptStr(r["Player Tactical Position"]) || null,
      player_name: playerMeta?.name || actor?.name || null,
      receiver_name: receiver ? receiver.name : null,
      progressive: parseBool(r["Progressive"]),
      key_pass: parseBool(r["Key Pass"]),
      assist: parseBool(r["Assist"]),
      line_breaking: parseBool(r["Line-Breaking"]),
      final_third_entry: parseBool(r["Final Third Entry"]),
      penalty_box_entry: parseBool(r["Penalty Box Entry"]),
      danger_zone_entry: parseBool(r["Danger Zone Entry"]),
      high_recovery: parseBool(r["High Recovery"]),
      under_pressure: parseBool(r["Under Pressure"]),
      cross: parseBool(r["Cross"]),
      cross_type: parseOptStr(r["Cross Type"]),
      pass_type_raw: parseOptStr(r["Pass Type"]),
      pass_directionality: parseOptStr(r["Pass Directionality"]),
      pass_distance: parseOptNum(r["Pass Distance"]),
      pass_angle: parseOptNum(r["Pass Angle"]),
      shot_distance: parseOptNum(r["Shot Distance"]),
      shot_angle: parseOptNum(r["Shot Angle"]),
      start_zone: parseOptStr(r["Start Zone"]),
      end_zone: parseOptStr(r["End Zone"]),
      counter_attack: parseBool(r["Counter-Attack"]),
    };

    let payload = null;

    if (et === "Ground Pass" || et === "High Pass" || et === "Low Pass") {
      const height = et === "Ground Pass" ? "ground" : et === "High Pass" ? "high" : "low";
      const outcome = mapPassOutcome(r["Outcome"]);
      const restart = mapRestart(r["Pass Type"]);
      const bodyPart = mapBodyPart(r["Body Part"]);

      let intendedRecipient = receiver ? receiver.player_key : null;
      if (!intendedRecipient) {
        intendedRecipient = "UNKNOWN";
        coercions.pass_missing_intended_recipient_to_UNKNOWN++;
      }

      let sPt = startPt;
      if (!sPt && endPt) {
        sPt = { ...endPt };
        coercions.pass_missing_start_coord_from_end++;
      }

      const qualifiers = { outcome, height, restart };
      if (bodyPart) qualifiers.body_part = bodyPart;
      if (baseContext.cross) qualifiers.cross = "yes";
      if (baseContext.under_pressure) qualifiers.under_pressure_observed = "yes";

      payload = {
        term_code: "pass",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers,
        participants: {
          actor: actor?.player_key,
          intended_recipient: intendedRecipient,
        },
        x: sPt?.x,
        y: sPt?.y,
        end_x: endPt?.x,
        end_y: endPt?.y,
        context: baseContext,
      };
    } else if (et === "Carry") {
      payload = {
        term_code: "carry",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: {},
        participants: { actor: actor?.player_key },
        x: startPt?.x,
        y: startPt?.y,
        end_x: endPt?.x,
        end_y: endPt?.y,
        context: baseContext,
      };
    } else if (et === "Interception") {
      const out = r["Outcome"];
      const ballOutcome =
        out === "Won" ? "retained" : out === "Lost Out" ? "out" : out === "Lost In Play" ? "to_opponent" : "unknown";
      payload = {
        term_code: "interception",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { ball_outcome: ballOutcome },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Press") {
      const dur = parseDurationMs(r["Duration"]);
      let durMs = dur.ms;
      if (durMs === null || dur.corrupt) {
        durMs = 3000;
        coercions.press_corrupt_or_missing_duration_to_3000ms++;
      }
      coercions.opponent_participant_coerced_to_OPP_UNKNOWN++;
      payload = {
        term_code: "pressure",
        kind: "interval",
        side,
        video_ms,
        video_end_ms: video_ms + durMs,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: {},
        participants: { actor: actor?.player_key, target: "OPP_UNKNOWN" },
        x: startPt?.x,
        y: startPt?.y,
        context: baseContext,
      };
    } else if (et === "Ball Recovery") {
      payload = {
        term_code: "recovery",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { ball_outcome: "retained" },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Foul Commit") {
      const ref = r["Referee Decision"];
      const card =
        ref === "Yellow Card"
          ? "yellow"
          : ref === "Red Card"
          ? "red"
          : ref === "Second Yellow"
          ? "second_yellow"
          : "none";
      coercions.opponent_participant_coerced_to_OPP_UNKNOWN++;
      payload = {
        term_code: "foul",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { card },
        participants: { actor: actor?.player_key, fouled: "OPP_UNKNOWN" },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Duel" && r["Extra Info"] === "Aerial") {
      const out = r["Outcome"];
      const ballOutcome =
        out === "Success In Play" ? "retained" : out === "Lost Out" ? "out" : out === "Lost In Play" ? "to_opponent" : "unknown";
      coercions.opponent_participant_coerced_to_OPP_UNKNOWN++;
      payload = {
        term_code: "aerial_duel",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { ball_outcome: ballOutcome },
        participants: { winner: actor?.player_key, loser: "OPP_UNKNOWN" },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Duel" && r["Extra Info"] === "Tackle") {
      const out = r["Outcome"];
      const tackleOutcome = out === "Success In Play" ? "won" : "missed";
      const ballOutcome =
        out === "Success In Play" ? "retained" : out === "Lost Out" ? "out" : out === "Lost In Play" ? "to_opponent" : "unknown";
      coercions.opponent_participant_coerced_to_OPP_UNKNOWN++;
      payload = {
        term_code: "tackle",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { outcome: tackleOutcome, ball_outcome: ballOutcome },
        participants: { actor: actor?.player_key, opponent: "OPP_UNKNOWN" },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Shot") {
      const bodyPart = mapBodyPart(r["Body Part"]) || "other";
      const outcome = mapShotOutcome(r["Outcome"]);
      payload = {
        term_code: "shot",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { body_part: bodyPart, outcome, restart: "none" },
        participants: { actor: actor?.player_key },
        x: startPt?.x,
        y: startPt?.y,
        context: baseContext,
      };
    } else if (et === "Miss control") {
      coercions.miscontrol_missing_ball_outcome_to_loose++;
      payload = {
        term_code: "miscontrol",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { ball_outcome: "loose" },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Goal Keeper") {
      const gkType = r["Save Technique"] === "Catching" ? "claim" : "save";
      const ballOutcome = r["Outcome"] === "Success" || r["Outcome"] === "In Play Safe" ? "retained" : "unknown";
      payload = {
        term_code: "gk_action",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { gk_type: gkType, ball_outcome: ballOutcome },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Clearance") {
      let bodyPart = mapBodyPart(r["Body Part"]);
      if (!bodyPart) {
        bodyPart = "other";
        coercions.clearance_missing_body_part_to_other++;
      }
      coercions.clearance_missing_ball_outcome_to_out++;
      payload = {
        term_code: "clearance",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { body_part: bodyPart, ball_outcome: "out" },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Dribble") {
      const outcome = r["Outcome"] === "Successful" ? "success" : "unknown";
      coercions.opponent_participant_coerced_to_OPP_UNKNOWN++;
      payload = {
        term_code: "take_on",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { outcome, ball_outcome: "retained" },
        participants: { actor: actor?.player_key, opponent: "OPP_UNKNOWN" },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else if (et === "Block") {
      coercions.block_missing_blocked_to_unknown++;
      coercions.block_missing_ball_outcome_to_loose++;
      payload = {
        term_code: "block",
        kind: "event",
        side,
        video_ms,
        player_key: actor?.player_key,
        shirt: actor?.shirt,
        qualifiers: { blocked: "unknown", ball_outcome: "loose" },
        participants: { actor: actor?.player_key },
        x: fieldPt?.x,
        y: fieldPt?.y,
        context: baseContext,
      };
    } else {
      unmappedCounts[et] = (unmappedCounts[et] || 0) + 1;
      continue;
    }

    const expectedCanonStart =
      payload.x !== undefined && payload.y !== undefined ? toCanon(payload.x, payload.y, attackDir) : null;
    const expectedCanonEnd =
      payload.end_x !== undefined && payload.end_y !== undefined
        ? toCanon(payload.end_x, payload.end_y, attackDir)
        : null;

    mappedEvents.push({
      rowNum: r.__rowNum,
      csvId: r["ID"] || String(r.__rowNum),
      period,
      expectedPeriodMs: periodOffsetMs,
      expectedCanonStart,
      expectedCanonEnd,
      payload,
    });
  }

  return {
    totalRows: rows.length,
    formation,
    players: [...playersMap.values()].sort((a, b) => a.shirt - b.shirt),
    mappedEvents,
    foldedCounts,
    unmappedCounts,
    coercions,
  };
}

// ── HTTP API Client ──────────────────────────────────────────────────────────

async function login(email, password) {
  const res = await fetch(`${BASE_URL}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE_URL },
    body: JSON.stringify({ email, password }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Login failed for ${email}: HTTP ${res.status} ${text}`);
  const setCookie = res.headers.get("set-cookie") || "";
  const m = setCookie.match(/mz_session=([^;]+)/);
  if (!m) throw new Error(`Login for ${email} did not return mz_session cookie`);
  return { cookie: `mz_session=${m[1]}`, body: JSON.parse(text) };
}

async function apiPost(endpoint, cookie, body) {
  const res = await fetch(`${BASE_URL}${endpoint}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE_URL, Cookie: cookie },
    body: JSON.stringify({ club: CLUB_ID, ...body }),
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data: json };
}

async function apiGet(endpoint, cookie) {
  const sep = endpoint.includes("?") ? "&" : "?";
  const res = await fetch(`${BASE_URL}${endpoint}${sep}club=${encodeURIComponent(CLUB_ID)}`, {
    method: "GET",
    headers: { Cookie: cookie },
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, ok: res.ok, data: json };
}

async function withTenant(pool, clubId, fn) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.club_id', $1, true)", [clubId]);
    const res = await fn(client);
    await client.query("COMMIT");
    return res;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

// ── Comprehensive Aggregation Engine (from frozen event_snapshot) ────────────

function computeComprehensiveMetrics(revisions, rosterPlayers, formation) {
  const team = {
    team_name: "G Club",
    formation,
    total_events: 0,
    passes: {
      total: 0,
      completed: 0,
      incomplete: 0,
      out: 0,
      completion_pct: 0,
      by_height: { ground: 0, low: 0, high: 0 },
      by_directionality: { Forward: 0, Lateral: 0, Backward: 0, unknown: 0 },
      avg_distance_m: 0,
    },
    set_pieces: {
      open_play: 0,
      throw_in: 0,
      free_kick: 0,
      corner: 0,
      goal_kick: 0,
      kick_off: 0,
    },
    shots: {
      total: 0,
      on_target: 0,
      goals: 0,
      saved: 0,
      blocked: 0,
      off_target: 0,
      avg_distance_m: 0,
      min_distance_m: null,
      max_distance_m: null,
      avg_angle_deg: 0,
    },
    carries: { total: 0, ended_dispossessed: 0, ended_foul_won: 0 },
    defensive: {
      tackles: 0,
      tackles_won: 0,
      interceptions: 0,
      recoveries: 0,
      clearances: 0,
      blocks: 0,
      aerial_duels: 0,
    },
    pressures: 0,
    take_ons: { total: 0, successful: 0 },
    gk_actions: 0,
    miscontrols: 0,
    fouls: { total: 0, yellow_cards: 0, red_cards: 0 },
    by_term: {},
    by_half: { "1H": 0, "2H": 0 },
  };

  const tactical = {
    progressive_total: 0,
    progressive_passes: 0,
    progressive_carries: 0,
    progressive_pass_rate_pct: 0,
    line_breaking: 0,
    line_breaking_rate_pct: 0,
    final_third_entries: 0,
    penalty_box_entries: 0,
    danger_zone_entries: 0,
    key_passes: 0,
    assists: 0,
    crosses_total: 0,
    crosses_by_type: {},
    under_pressure_events: 0,
    under_pressure_rate_pct: 0,
    high_recoveries: 0,
    folded_dispossessed: 0,
    folded_foul_won: 0,
  };

  const passDistances = [];
  const shotDistances = [];
  const shotAngles = [];

  const rosterByKey = new Map(rosterPlayers.map((p) => [p.player_key, p]));
  const playerMap = new Map();
  for (const p of rosterPlayers) {
    playerMap.set(p.player_key, {
      player_key: p.player_key,
      shirt: p.shirt,
      name: p.name,
      tactical_position: p.position_code || "UNK",
      total_actions: 0,
      passes_completed: 0,
      passes_attempted: 0,
      pass_completion_pct: 0,
      progressive_passes: 0,
      progressive_carries: 0,
      line_breaking: 0,
      final_third_entries: 0,
      penalty_box_entries: 0,
      danger_zone_entries: 0,
      key_passes: 0,
      shots: 0,
      carries: 0,
      recoveries: 0,
      interceptions: 0,
      tackles: 0,
      pressures: 0,
      turnovers: 0,
      dispossessed_folded: 0,
      miscontrols: 0,
    });
  }

  for (const r of revisions) {
    const q = typeof r.qualifiers === "string" ? JSON.parse(r.qualifiers) : r.qualifiers || {};
    const p = typeof r.participants === "string" ? JSON.parse(r.participants) : r.participants || {};
    const ctx = typeof r.context === "string" ? JSON.parse(r.context) : r.context || {};

    team.total_events++;
    team.by_term[r.term_code] = (team.by_term[r.term_code] || 0) + 1;
    team.by_half[Number(r.period) === 2 ? "2H" : "1H"]++;

    const actorKey = p.actor || p.winner || null;
    let pl = actorKey ? playerMap.get(actorKey) : null;
    if (!pl && actorKey) {
      const meta = rosterByKey.get(actorKey);
      pl = {
        player_key: actorKey,
        shirt: meta?.shirt ?? 0,
        name: ctx.player_name || meta?.name || actorKey,
        tactical_position: ctx.tactical_position || meta?.position_code || "UNK",
        total_actions: 0,
        passes_completed: 0,
        passes_attempted: 0,
        pass_completion_pct: 0,
        progressive_passes: 0,
        progressive_carries: 0,
        line_breaking: 0,
        final_third_entries: 0,
        penalty_box_entries: 0,
        danger_zone_entries: 0,
        key_passes: 0,
        shots: 0,
        carries: 0,
        recoveries: 0,
        interceptions: 0,
        tackles: 0,
        pressures: 0,
        turnovers: 0,
        dispossessed_folded: 0,
        miscontrols: 0,
      };
      playerMap.set(actorKey, pl);
    }
    if (pl) pl.total_actions++;

    // Tactical flags from context
    if (ctx.progressive) {
      tactical.progressive_total++;
      if (r.term_code === "pass") {
        tactical.progressive_passes++;
        if (pl) pl.progressive_passes++;
      } else if (r.term_code === "carry") {
        tactical.progressive_carries++;
        if (pl) pl.progressive_carries++;
      }
    }
    if (ctx.line_breaking) {
      tactical.line_breaking++;
      if (pl) pl.line_breaking++;
    }
    if (ctx.final_third_entry) {
      tactical.final_third_entries++;
      if (pl) pl.final_third_entries++;
    }
    if (ctx.penalty_box_entry) {
      tactical.penalty_box_entries++;
      if (pl) pl.penalty_box_entries++;
    }
    if (ctx.danger_zone_entry) {
      tactical.danger_zone_entries++;
      if (pl) pl.danger_zone_entries++;
    }
    if (ctx.key_pass) {
      tactical.key_passes++;
      if (pl) pl.key_passes++;
    }
    if (ctx.assist) tactical.assists++;
    if (ctx.cross) {
      tactical.crosses_total++;
      const cType = ctx.cross_type || "Unspecified";
      tactical.crosses_by_type[cType] = (tactical.crosses_by_type[cType] || 0) + 1;
    }
    if (ctx.under_pressure) tactical.under_pressure_events++;
    if (ctx.high_recovery) tactical.high_recoveries++;

    if (ctx.ended_by === "dispossessed") {
      tactical.folded_dispossessed++;
      if (pl) {
        pl.dispossessed_folded++;
        pl.turnovers++;
      }
    } else if (ctx.ended_by === "foul_won") {
      tactical.folded_foul_won++;
    }

    // Per-term accumulation
    switch (r.term_code) {
      case "pass": {
        team.passes.total++;
        if (q.outcome === "completed") team.passes.completed++;
        else if (q.outcome === "out") team.passes.out++;
        else team.passes.incomplete++;

        const h = q.height || "ground";
        if (Object.hasOwn(team.passes.by_height, h)) team.passes.by_height[h]++;

        const dir = ctx.pass_directionality || "unknown";
        if (Object.hasOwn(team.passes.by_directionality, dir)) team.passes.by_directionality[dir]++;
        else team.passes.by_directionality.unknown++;

        if (typeof ctx.pass_distance === "number") passDistances.push(ctx.pass_distance);

        const rst = q.restart || "none";
        if (rst === "none") team.set_pieces.open_play++;
        else if (Object.hasOwn(team.set_pieces, rst)) team.set_pieces[rst]++;

        if (pl) {
          pl.passes_attempted++;
          if (q.outcome === "completed") pl.passes_completed++;
        }
        break;
      }
      case "shot": {
        team.shots.total++;
        if (q.outcome === "goal") {
          team.shots.goals++;
          team.shots.on_target++;
        } else if (q.outcome === "saved") {
          team.shots.saved++;
          team.shots.on_target++;
        } else if (q.outcome === "blocked") {
          team.shots.blocked++;
        } else {
          team.shots.off_target++;
        }
        if (typeof ctx.shot_distance === "number") shotDistances.push(ctx.shot_distance);
        if (typeof ctx.shot_angle === "number") shotAngles.push(ctx.shot_angle);
        if (pl) pl.shots++;
        break;
      }
      case "carry":
        team.carries.total++;
        if (ctx.ended_by === "dispossessed") team.carries.ended_dispossessed++;
        if (ctx.ended_by === "foul_won") team.carries.ended_foul_won++;
        if (pl) pl.carries++;
        break;
      case "tackle":
        team.defensive.tackles++;
        if (q.outcome === "won") team.defensive.tackles_won++;
        if (pl) pl.tackles++;
        break;
      case "interception":
        team.defensive.interceptions++;
        if (pl) pl.interceptions++;
        break;
      case "recovery":
        team.defensive.recoveries++;
        if (pl) pl.recoveries++;
        break;
      case "clearance":
        team.defensive.clearances++;
        break;
      case "block":
        team.defensive.blocks++;
        break;
      case "aerial_duel":
        team.defensive.aerial_duels++;
        break;
      case "pressure":
        team.pressures++;
        if (pl) pl.pressures++;
        break;
      case "take_on":
        team.take_ons.total++;
        if (q.outcome === "success") team.take_ons.successful++;
        break;
      case "gk_action":
        team.gk_actions++;
        break;
      case "miscontrol":
        team.miscontrols++;
        if (pl) {
          pl.miscontrols++;
          pl.turnovers++;
        }
        break;
      case "foul":
        team.fouls.total++;
        if (q.card === "yellow" || q.card === "second_yellow") team.fouls.yellow_cards++;
        if (q.card === "red" || q.card === "second_yellow") team.fouls.red_cards++;
        break;
    }
  }

  // Finalize rates & averages
  team.passes.completion_pct = pct(team.passes.completed, team.passes.total);
  if (passDistances.length > 0) {
    team.passes.avg_distance_m = roundNum(
      passDistances.reduce((a, b) => a + b, 0) / passDistances.length,
      2
    );
  }
  if (shotDistances.length > 0) {
    team.shots.avg_distance_m = roundNum(
      shotDistances.reduce((a, b) => a + b, 0) / shotDistances.length,
      2
    );
    team.shots.min_distance_m = Math.min(...shotDistances);
    team.shots.max_distance_m = Math.max(...shotDistances);
  }
  if (shotAngles.length > 0) {
    team.shots.avg_angle_deg = roundNum(
      shotAngles.reduce((a, b) => a + b, 0) / shotAngles.length,
      2
    );
  }

  tactical.progressive_pass_rate_pct = pct(tactical.progressive_passes, team.passes.total);
  tactical.line_breaking_rate_pct = pct(tactical.line_breaking, team.passes.total);
  tactical.under_pressure_rate_pct = pct(tactical.under_pressure_events, team.total_events);

  const playerLeaderboard = [...playerMap.values()]
    .map((p) => ({
      ...p,
      pass_completion_pct: pct(p.passes_completed, p.passes_attempted),
    }))
    .sort((a, b) => b.total_actions - a.total_actions || a.shirt - b.shirt);

  return {
    team_summary: team,
    tactical_progression: tactical,
    player_leaderboard: playerLeaderboard,
  };
}

// ── Main Pipeline ────────────────────────────────────────────────────────────

async function main() {
  console.log("==========================================================================");
  console.log("  MEZZALA Upgraded CSV Batch Verification & Tactical Aggregation (TEST-000)");
  console.log("==========================================================================");
  console.log(`Server : ${BASE_URL}`);
  console.log(`CSV    : ${CSV_PATH}`);
  console.log(`Tenant : ${CLUB_ID} (mezzala_test ONLY)`);

  // 1. Parse CSV, Auto-Extract Lineup & Formation, Fold Dispossessed/Foul Won
  const parsed = parseAndMapCsv(CSV_PATH);
  const foldedTotal = Object.values(parsed.foldedCounts).reduce((a, b) => a + b, 0);
  const unmappedTotal = Object.values(parsed.unmappedCounts).reduce((a, b) => a + b, 0);

  console.log("\n[1/6] RFC-4180 CSV Parsing, Lineup Extraction & Tactical Mapping");
  console.log(`  Formation           : ${parsed.formation}`);
  console.log(`  Auto-parsed Lineup  : ${parsed.players.length} players (${parsed.players.map((p) => `#${p.shirt} ${p.position_code}`).join(", ")})`);
  console.log(`  Total CSV data rows : ${parsed.totalRows}`);
  console.log(`  Mapped canonical    : ${parsed.mappedEvents.length}`);
  console.log(`  Folded into Carry   : ${foldedTotal} (Dispossessed: ${parsed.foldedCounts.Dispossessed}, Foul Won: ${parsed.foldedCounts["Foul Won"]})`);
  console.log(`  Unmapped rows       : ${unmappedTotal}`);
  for (const [et, count] of Object.entries(parsed.unmappedCounts)) {
    console.log(`    - ${et} (${count}): ${UNMAPPED_REASONS[et] || "Not in mz-pilot-v0.1"}`);
  }
  if (parsed.mappedEvents.length + foldedTotal + unmappedTotal !== parsed.totalRows) {
    throw new Error("Row accounting mismatch: mapped + folded + unmapped !== totalRows");
  }

  // 2. Authenticate & Setup Fixtures
  console.log("\n[2/6] Authenticating TEST-000 users & setting up match fixtures...");
  const annotator = await login("annotator1@mezzala.test", "Password123!");
  const qaLead = await login("qalead@mezzala.test", "Password123!");
  const admin = await login("admin@mezzala.test", "Password123!");

  const appPool = new pg.Pool({ connectionString: DB_URL_APP });
  const ownerPool = new pg.Pool({ connectionString: DB_URL_OWNER });

  try {
    const existingMatch = await ownerPool.query(
      `SELECT id FROM tg_match WHERE club_id = $1 AND code = $2`,
      [CLUB_ID, MATCH_CODE]
    );
    if (existingMatch.rows.length > 0) {
      const oldId = existingMatch.rows[0].id;
      console.log(`  Cleaning prior ${MATCH_CODE} (id=${oldId}) in TEST-000...`);
      const oc = await ownerPool.connect();
      try {
        await oc.query("SET session_replication_role = replica;");
        await oc.query(`DELETE FROM analysis_run WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM event_snapshot WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM match_signoff WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM counting_assignment WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM qa_decision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)`, [oldId]);
        await oc.query(`DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)`, [oldId]);
        await oc.query(`DELETE FROM annotation WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1)`, [oldId]);
        await oc.query(`DELETE FROM tagging_pass WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM sync_anchor WHERE sync_set_id IN (SELECT id FROM sync_set WHERE match_id = $1)`, [oldId]);
        await oc.query(`DELETE FROM sync_set WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_direction WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_minors WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_lineup WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM media_job WHERE asset_ref IN (SELECT id::text FROM media_asset WHERE match_id = $1)`, [oldId]);
        await oc.query(`DELETE FROM media_asset WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM rights_record WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_match_status WHERE match_id = $1`, [oldId]);
        await oc.query(`DELETE FROM tg_match WHERE club_id = $1 AND id = $2`, [CLUB_ID, oldId]);
        await oc.query("SET session_replication_role = origin;");
      } finally {
        oc.release();
      }
    }

    await apiPost("/api/tagging", qaLead.cookie, { op: "taxonomy.freeze" });

    const polCheck = await apiGet("/api/qa?op=policy", qaLead.cookie);
    if (!polCheck.data?.active) {
      const prop = await apiPost("/api/qa", qaLead.cookie, { op: "policy_propose", rate: 0.25, kind: "all" });
      if (!prop.ok) throw new Error(`policy_propose failed: ${JSON.stringify(prop.data)}`);
      const pendingId = prop.data.pending_id || prop.data.id || prop.data.pending?.id;
      const signPol = await apiPost("/api/qa", admin.cookie, { op: "policy_sign", pending_id: pendingId });
      if (!signPol.ok) throw new Error(`policy_sign failed: ${JSON.stringify(signPol.data)}`);
    }

    const teamsRes = await apiGet("/api/tagging?op=teams", qaLead.cookie);
    const existingTeams = teamsRes.data?.teams || [];
    async function ensureTeam(code, name, name_ar, is_tenant_team) {
      const found = existingTeams.find((t) => t.code === code);
      if (found) return found.id;
      const created = await apiPost("/api/tagging", qaLead.cookie, {
        op: "team.add",
        code,
        name,
        name_ar,
        is_tenant_team,
      });
      if (!created.ok) throw new Error(`team.add(${code}) failed: ${JSON.stringify(created.data)}`);
      return created.data.id || created.data.team?.id;
    }

    const ownTeamId = await ensureTeam("CSV_GCLUB", "G Club", "جي كلوب", true);
    const oppTeamId = await ensureTeam("CSV_LEVELS", "Levels Fc", "ليفلز إف سي", false);

    const matchRes = await apiPost("/api/tagging", qaLead.cookie, {
      op: "match.save",
      code: MATCH_CODE,
      match_date: "2026-11-22",
      home_team_id: ownTeamId,
      away_team_id: oppTeamId,
      competition: "CSV Verification Friendly",
      venue: "Mezzala Test Pitch",
      pitch_length_m: PITCH_LENGTH,
      pitch_width_m: PITCH_WIDTH,
      force: true,
    });
    if (!matchRes.ok) throw new Error(`match.save failed: ${JSON.stringify(matchRes.data)}`);
    const matchId = matchRes.data.id || matchRes.data.match_id || matchRes.data.match?.id;

    // Auto-populated lineup with real shirt numbers, names, and position_code from CSV Lineup
    const ownLineupRes = await apiPost("/api/tagging", qaLead.cookie, {
      op: "lineup.save",
      match_id: matchId,
      side: "own",
      expected_version: 0,
      players: parsed.players.map((p) => ({
        shirt: p.shirt,
        label: p.name,
        player_key: p.player_key,
        position_code: p.position_code,
        starter: true,
      })),
    });
    if (!ownLineupRes.ok) throw new Error(`lineup.save(own) failed: ${JSON.stringify(ownLineupRes.data)}`);

    const oppLineupRes = await apiPost("/api/tagging", qaLead.cookie, {
      op: "lineup.save",
      match_id: matchId,
      side: "opp",
      expected_version: 0,
      players: Array.from({ length: 11 }, (_, i) => ({
        shirt: i + 1,
        label: `Levels Player ${i + 1}`,
        player_key: `OPP_${i + 1}`,
        starter: true,
      })),
    });
    if (!oppLineupRes.ok) throw new Error(`lineup.save(opp) failed: ${JSON.stringify(oppLineupRes.data)}`);

    for (const side of ["own", "opp"]) {
      const mRes = await apiPost("/api/tagging", qaLead.cookie, {
        op: "minors.set",
        match_id: matchId,
        side,
        status: "none",
      });
      if (!mRes.ok) throw new Error(`minors.set(${side}) failed: ${JSON.stringify(mRes.data)}`);
    }

    for (const [period, attack_dir] of [
      [1, "left_to_right"],
      [2, "right_to_left"],
    ]) {
      const dRes = await apiPost("/api/tagging", qaLead.cookie, {
        op: "direction.set",
        match_id: matchId,
        period,
        attack_dir,
      });
      if (!dRes.ok) throw new Error(`direction.set(${period}) failed: ${JSON.stringify(dRes.data)}`);
    }

    const syncRes = await apiPost("/api/tagging", qaLead.cookie, {
      op: "sync.save",
      match_id: matchId,
      expected_version: 0,
      anchors: [
        { period: 1, kind: "kickoff", video_ms: KICKOFF_1H_VIDEO_MS, period_ms: 0 },
        { period: 2, kind: "kickoff", video_ms: KICKOFF_2H_VIDEO_MS, period_ms: 0 },
      ],
    });
    if (!syncRes.ok) throw new Error(`sync.save failed: ${JSON.stringify(syncRes.data)}`);

    const mediaAssetId = await withTenant(appPool, CLUB_ID, async (c) => {
      const rr = await c.query(
        `INSERT INTO rights_record (club_id, match_id, source, purpose, status)
         VALUES ($1, $2, 'mezzala_owned_test', 'test', 'active') RETURNING id`,
        [CLUB_ID, matchId]
      );
      const fakeSha = createHash("sha256").update(`csv-verify-${matchId}`).digest("hex");
      const ma = await c.query(
        `INSERT INTO media_asset
           (club_id, match_id, kind, filename, storage_key, bytes, sha256, duration_ms, upload_state, rights_record_id)
         VALUES ($1, $2, 'original', 'csv-verify-1st.mp4', $3, 1048576, $4, $5, 'completed', $6)
         RETURNING id`,
        [CLUB_ID, matchId, `${CLUB_ID}/csv-verify/${matchId}.mp4`, fakeSha, MEDIA_DURATION_MS, rr.rows[0].id]
      );
      const assetId = ma.rows[0].id;
      await c.query(
        `INSERT INTO media_job (club_id, kind, asset_ref, payload, status, result)
         VALUES ($1, 'hash', $2, $3::jsonb, 'succeeded', $4::jsonb),
                ($1, 'probe', $2, $3::jsonb, 'succeeded', $5::jsonb)`,
        [
          CLUB_ID,
          String(assetId),
          JSON.stringify({ key: `${CLUB_ID}/csv-verify/${matchId}.mp4` }),
          JSON.stringify({ sha256: fakeSha, matches_expected: true }),
          JSON.stringify({ duration_ms: MEDIA_DURATION_MS }),
        ]
      );
      return assetId;
    });

    // 3. Batch Ingest via op: "annotate.batch" & Benchmark
    console.log(`\n[3/6] Opening primary pass & batch-ingesting ${parsed.mappedEvents.length} events via annotate.batch...`);
    const openRes = await apiPost("/api/tagging", annotator.cookie, {
      op: "pass.open",
      match_id: matchId,
      purpose: "primary",
      blind: false,
      media_asset_id: mediaAssetId,
    });
    if (!openRes.ok) throw new Error(`pass.open failed: ${JSON.stringify(openRes.data)}`);
    const passId = openRes.data.id || openRes.data.pass_id || openRes.data.pass?.id;

    const batchPayloadEvents = parsed.mappedEvents.map((ev) => ({
      client_op_id: `csv_verify_${matchId}_${ev.rowNum}_${ev.csvId}`,
      ...ev.payload,
    }));

    const t0 = performance.now();
    const batchRes = await apiPost("/api/tagging", annotator.cookie, {
      op: "annotate.batch",
      pass_id: passId,
      events: batchPayloadEvents,
    });
    const batchMs = roundNum(performance.now() - t0, 1);
    if (!batchRes.ok) {
      throw new Error(`annotate.batch failed: HTTP ${batchRes.status} ${JSON.stringify(batchRes.data)}`);
    }

    const batchResults = batchRes.data.results || [];
    if (batchResults.length !== parsed.mappedEvents.length) {
      throw new Error(`Batch result count ${batchResults.length} !== ${parsed.mappedEvents.length}`);
    }

    const createdRevisions = [];
    const annotatedTermsBySidePeriod = new Map();
    let deriveVerified = 0;

    for (let i = 0; i < parsed.mappedEvents.length; i++) {
      const ev = parsed.mappedEvents[i];
      const r = batchResults[i];
      if (Number(r.period_ms) !== ev.expectedPeriodMs) {
        throw new Error(
          `derive() mismatch at CSV row ${ev.rowNum}: expected ${ev.expectedPeriodMs}, got ${r.period_ms}`
        );
      }
      deriveVerified++;
      createdRevisions.push({
        annotation_id: r.annotation_id,
        revision_id: r.revision_id,
        term_code: ev.payload.term_code,
        side: ev.payload.side,
        period: ev.period,
        expectedCanonStart: ev.expectedCanonStart,
        expectedCanonEnd: ev.expectedCanonEnd,
      });

      const key = `${ev.payload.side}:${ev.period}`;
      if (!annotatedTermsBySidePeriod.has(key)) annotatedTermsBySidePeriod.set(key, new Set());
      annotatedTermsBySidePeriod.get(key).add(ev.payload.term_code);
    }

    const eventsPerSec = Math.round((createdRevisions.length / Math.max(batchMs, 1)) * 1000);
    console.log(
      `  annotate.batch inserted ${batchRes.data.inserted} events in ${batchMs} ms (${eventsPerSec} events/sec, 1 HTTP call, 1 DB tx; derive() verified on ${deriveVerified}/${createdRevisions.length}).`
    );

    for (const [key, termSet] of annotatedTermsBySidePeriod.entries()) {
      const [side, periodStr] = key.split(":");
      const covRes = await apiPost("/api/tagging", annotator.cookie, {
        op: "coverage.declare",
        pass_id: passId,
        side,
        period: Number(periodStr),
        term_codes: [...termSet].sort(),
      });
      if (!covRes.ok) throw new Error(`coverage.declare(${key}) failed: ${JSON.stringify(covRes.data)}`);
    }

    const subRes = await apiPost("/api/tagging", annotator.cookie, { op: "pass.submit", pass_id: passId });
    if (!subRes.ok) throw new Error(`pass.submit failed: ${JSON.stringify(subRes.data)}`);

    // 4. QA Review, Counting Assign, Sign, Freeze
    console.log(`\n[4/6] Running QA review (accepting ${createdRevisions.length} revisions), counting_assign, sign, freeze...`);
    let acceptedCount = 0;
    for (const rev of createdRevisions) {
      const decRes = await apiPost("/api/qa", qaLead.cookie, {
        op: "decide",
        revision_id: rev.revision_id,
        decision: "accept",
      });
      if (!decRes.ok) {
        throw new Error(`decide(accept) failed for rev ${rev.revision_id}: ${JSON.stringify(decRes.data)}`);
      }
      acceptedCount++;
    }

    let assignedCells = 0;
    for (const [key, termSet] of annotatedTermsBySidePeriod.entries()) {
      const [side, periodStr] = key.split(":");
      for (const term_code of termSet) {
        const caRes = await apiPost("/api/qa", qaLead.cookie, {
          op: "counting_assign",
          match_id: matchId,
          side,
          period: Number(periodStr),
          term_code,
          pass_id: passId,
        });
        if (!caRes.ok) throw new Error(`counting_assign(${key}:${term_code}) failed: ${JSON.stringify(caRes.data)}`);
        assignedCells++;
      }
    }

    const signRes = await apiPost("/api/qa", qaLead.cookie, {
      op: "sign",
      match_id: matchId,
      scope: "match",
      reason: "CSV batch verification QA sign-off",
    });
    if (!signRes.ok) throw new Error(`sign failed: ${JSON.stringify(signRes.data)}`);

    const freezeRes = await apiPost("/api/qa", qaLead.cookie, { op: "freeze", match_id: matchId });
    if (!freezeRes.ok) throw new Error(`freeze failed: ${JSON.stringify(freezeRes.data)}`);
    const snapshotId = freezeRes.data.snapshot_id || freezeRes.data.snapshot?.id || freezeRes.data.id;
    const contentSha256 = freezeRes.data.content_sha256 || freezeRes.data.snapshot?.content_sha256;
    console.log(`  QA accepted ${acceptedCount}, assigned ${assignedCells} cells, signed & froze snapshot_id=${snapshotId}`);

    // 5. Read Frozen Snapshot Revisions & Compute Comprehensive Metrics
    console.log("\n[5/6] Computing Team, Tactical & Per-Player aggregations from frozen event_snapshot...");
    const frozenData = await withTenant(appPool, CLUB_ID, async (c) => {
      const snapRow = await c.query(
        `SELECT id, match_id, content_sha256, revision_ids, created_at
           FROM event_snapshot WHERE id = $1 AND club_id = $2`,
        [snapshotId, CLUB_ID]
      );
      const snap = snapRow.rows[0];
      const revsRes = await c.query(
        `SELECT ar.id, ar.annotation_id, ar.term_code, ar.side, ar.period, ar.video_ms, ar.video_end_ms,
                ar.period_ms, ar.qualifiers, ar.participants, ar.context, ar.x, ar.y, ar.end_x, ar.end_y
           FROM annotation_revision ar
          WHERE ar.club_id = $1 AND ar.id = ANY($2::bigint[])
          ORDER BY ar.video_ms ASC, ar.id ASC`,
        [CLUB_ID, snap.revision_ids || []]
      );
      return { snap, revisions: revsRes.rows };
    });

    const expectedByRevId = new Map(createdRevisions.map((r) => [Number(r.revision_id), r]));
    let coordsVerified = 0;
    for (const r of frozenData.revisions) {
      const exp = expectedByRevId.get(Number(r.id));
      if (exp?.expectedCanonStart) {
        if (
          Math.abs(Number(r.x) - exp.expectedCanonStart.x) > 0.01 ||
          Math.abs(Number(r.y) - exp.expectedCanonStart.y) > 0.01
        ) {
          throw new Error(`toCanon mismatch on rev ${r.id}`);
        }
        coordsVerified++;
      }
    }

    const metrics = computeComprehensiveMetrics(frozenData.revisions, parsed.players, parsed.formation);

    const summary = {
      generated_at: new Date().toISOString(),
      club_id: CLUB_ID,
      match_code: MATCH_CODE,
      match_id: Number(matchId),
      pass_id: Number(passId),
      snapshot_id: Number(snapshotId),
      content_sha256: frozenData.snap.content_sha256 || contentSha256,
      source_csv: path.basename(CSV_PATH),
      formation: parsed.formation,
      ingestion_benchmark: {
        method: "annotate.batch",
        events_inserted: batchRes.data.inserted,
        duration_ms: batchMs,
        events_per_sec: eventsPerSec,
      },
      pipeline_counts: {
        csv_total_rows: parsed.totalRows,
        csv_mapped_rows: parsed.mappedEvents.length,
        csv_folded_rows: foldedTotal,
        csv_unmapped_rows: unmappedTotal,
        stored_annotations: createdRevisions.length,
        qa_accepted_revisions: acceptedCount,
        frozen_snapshot_revisions: frozenData.revisions.length,
        coords_verified_count: coordsVerified,
        derive_verified_count: deriveVerified,
      },
      folded_breakdown: parsed.foldedCounts,
      unmapped_breakdown: parsed.unmappedCounts,
      coercions: parsed.coercions,
      ...metrics,
    };

    fs.mkdirSync(path.dirname(EXPORT_PATH), { recursive: true });
    fs.writeFileSync(EXPORT_PATH, JSON.stringify(summary, null, 2), "utf8");

    // 6. Persist analysis_run & verify read-back
    console.log("[6/6] Persisting analysis_run in mezzala_test (TEST-000) & verifying read-back...");
    const analysisRunId = await withTenant(appPool, CLUB_ID, async (c) => {
      const ins = await c.query(
        `INSERT INTO analysis_run (club_id, match_id, snapshot_id, engine_version, status, results)
         VALUES ($1, $2, $3, 'mz-metrics-ts@0.2', 'done', $4::jsonb)
         RETURNING id`,
        [CLUB_ID, matchId, snapshotId, JSON.stringify(summary)]
      );
      return Number(ins.rows[0].id);
    });

    const runApiRes = await apiGet(`/api/qa?op=run&run_id=${analysisRunId}`, qaLead.cookie);
    if (!runApiRes.ok) throw new Error(`GET /api/qa?op=run failed: ${JSON.stringify(runApiRes.data)}`);
    const dbTotal = runApiRes.data.run?.results?.team_summary?.total_events;
    if (dbTotal !== frozenData.revisions.length) {
      throw new Error(`DB read-back mismatch: ${dbTotal} !== ${frozenData.revisions.length}`);
    }

    summary.analysis_run_id = analysisRunId;
    fs.writeFileSync(EXPORT_PATH, JSON.stringify(summary, null, 2), "utf8");

    // ── Print Clean Formatted Tables ─────────────────────────────────────────
    const t = metrics.team_summary;
    const tac = metrics.tactical_progression;

    console.log("\n==========================================================================");
    console.log("  1. PIPELINE & INGESTION BENCHMARK SUMMARY");
    console.log("==========================================================================");
    for (const [k, v] of [
      ["Tenant / Match", `${CLUB_ID} / ${MATCH_CODE} (match_id=${matchId}, ${parsed.formation})`],
      ["Snapshot / Run ID", `snapshot_id=${snapshotId}, analysis_run_id=${analysisRunId}`],
      ["Snapshot SHA-256", summary.content_sha256],
      ["Batch Ingestion Speed", `${batchRes.data.inserted} events in ${batchMs} ms (${eventsPerSec} events/sec via 1 annotate.batch tx)`],
      ["CSV Accounting", `${parsed.totalRows} total = ${parsed.mappedEvents.length} mapped + ${foldedTotal} folded + ${unmappedTotal} unmapped`],
      ["Frozen / DB Read-Back", `${frozenData.revisions.length} frozen revisions / ${dbTotal} verified in analysis_run`],
    ]) {
      console.log(`  ${k.padEnd(24)} : ${v}`);
    }

    console.log("\n==========================================================================");
    console.log("  2. TEAM & TACTICAL PROGRESSION SUMMARY (G Club — 1H)");
    console.log("==========================================================================");
    for (const [k, v] of [
      ["Passes", `${t.passes.completed}/${t.passes.total} (${t.passes.completion_pct}%) | Height: G=${t.passes.by_height.ground} L=${t.passes.by_height.low} H=${t.passes.by_height.high} | Avg Dist: ${t.passes.avg_distance_m}m`],
      ["Pass Directionality", `Forward=${t.passes.by_directionality.Forward}, Lateral=${t.passes.by_directionality.Lateral}, Backward=${t.passes.by_directionality.Backward}`],
      ["Set Pieces", `Open Play=${t.set_pieces.open_play}, Throw-in=${t.set_pieces.throw_in}, FK=${t.set_pieces.free_kick}, Corner=${t.set_pieces.corner}, GK=${t.set_pieces.goal_kick}, KO=${t.set_pieces.kick_off}`],
      ["Shots", `${t.shots.total} (${t.shots.on_target} OT, ${t.shots.goals} G, ${t.shots.blocked} Blk, ${t.shots.off_target} Off) | Dist: avg ${t.shots.avg_distance_m}m (${t.shots.min_distance_m}–${t.shots.max_distance_m}m)`],
      ["Progressive Actions", `${tac.progressive_total} total (${tac.progressive_passes} passes [${tac.progressive_pass_rate_pct}%], ${tac.progressive_carries} carries)`],
      ["Penetration", `Line-Breaking=${tac.line_breaking} (${tac.line_breaking_rate_pct}%), Final 3rd=${tac.final_third_entries}, Box=${tac.penalty_box_entries}, Danger Zone=${tac.danger_zone_entries}`],
      ["Creation & Crosses", `Key Passes=${tac.key_passes}, Assists=${tac.assists}, Crosses=${tac.crosses_total} (${Object.entries(tac.crosses_by_type).map(([c, n]) => `${c}:${n}`).join(", ")})`],
      ["Pressure & Recoveries", `Under Pressure=${tac.under_pressure_events} (${tac.under_pressure_rate_pct}%), High Recoveries=${tac.high_recoveries}, Pressures=${t.pressures}`],
      ["Defensive & Turnovers", `Tackles=${t.defensive.tackles} (${t.defensive.tackles_won} won), Int=${t.defensive.interceptions}, Rec=${t.defensive.recoveries}, Folded Disp=${tac.folded_dispossessed}, Misctrl=${t.miscontrols}`],
    ]) {
      console.log(`  ${k.padEnd(24)} : ${v}`);
    }

    console.log("\n==========================================================================");
    console.log("  3. PER-PLAYER LEADERBOARD (G Club — 1H)");
    console.log("==========================================================================");
    console.log(
      `  ${"#".padStart(2)} ${"Player".padEnd(22)} ${"Pos".padEnd(4)} ${"Act".padStart(3)} ${"Pass".padStart(7)} ${"Cmp%".padStart(6)} ${"PrgP".padStart(4)} ${"PrgC".padStart(4)} ${"F3rd".padStart(4)} ${"Box".padStart(3)} ${"Rec".padStart(3)} ${"Int".padStart(3)} ${"TO".padStart(2)}`
    );
    console.log("  " + "-".repeat(78));
    for (const pl of metrics.player_leaderboard) {
      const passStr = `${pl.passes_completed}/${pl.passes_attempted}`;
      console.log(
        `  ${String(pl.shirt).padStart(2)} ${pl.name.slice(0, 22).padEnd(22)} ${pl.tactical_position.padEnd(4)} ${String(pl.total_actions).padStart(3)} ${passStr.padStart(7)} ${(pl.pass_completion_pct.toFixed(1) + "%").padStart(6)} ${String(pl.progressive_passes).padStart(4)} ${String(pl.progressive_carries).padStart(4)} ${String(pl.final_third_entries).padStart(4)} ${String(pl.penalty_box_entries).padStart(3)} ${String(pl.recoveries).padStart(3)} ${String(pl.interceptions).padStart(3)} ${String(pl.turnovers).padStart(2)}`
      );
    }
    console.log("==========================================================================");
    console.log(`  JSON Export: ${EXPORT_PATH}`);
    console.log("  ALL CHECKS PASSED. Fixture kept in mezzala_test for manual inspection.");
    console.log("==========================================================================");
  } finally {
    await appPool.end();
    await ownerPool.end();
  }
}

main().catch((err) => {
  console.error("\n[FATAL]", err);
  process.exit(1);
});
