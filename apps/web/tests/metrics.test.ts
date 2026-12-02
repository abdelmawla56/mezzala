// apps/web/tests/metrics.test.ts
/**
 * Unit & integration tests for the native MEZZALA match aggregation engine
 * (`apps/web/lib/qa/metrics.ts`) and `POST/GET /api/qa op=run`:
 *   1. Determinism: repeated calls on identical snapshot produce byte-identical JSON
 *   2. Coverage safety (R1, R2, R6, R7): uncovered halves & uncovered terms are `null`, never `0`
 *   3. Exact numeric parity against `G_Club_Levels_Fc_20261122_Eyad_Jinno 1st.csv`
 *      (257 passes, 196 completed, 76.26%, 6 shots, 49 progressive actions, 11 players)
 *   4. End-to-end POST /api/qa op=run -> analysis_run persistence -> GET /api/qa op=run
 *      by run_id and match_id, with role enforcement and zero-debris cleanup.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, createHash } from "node:crypto";
import pg from "pg";
import pool from "../lib/db.ts";
import { withTenant } from "../lib/db/with-tenant.ts";
import { GET, POST } from "../app/api/qa/route.ts";
import {
  computeMatchMetrics,
  DASHBOARD_SCHEMA_VERSION,
  ENGINE_VERSION,
  type SnapshotRevisionRow,
  type LineupPlayerContext,
} from "../lib/qa/metrics.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CSV_PATH = path.resolve(
  __dirname,
  "../../../docs/G_Club_Levels_Fc_20261122_Eyad_Jinno 1st.csv"
);

function parseCsvRfc4180(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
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
      if (ch === '"') inQuotes = true;
      else if (ch === ",") {
        row.push(field);
        field = "";
      } else if (ch === "\r") {
        // ignore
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

function buildCsvFixture(): {
  revisions: SnapshotRevisionRow[];
  lineup: LineupPlayerContext[];
  coveredTerms: string[];
} {
  const matrix = parseCsvRfc4180(fs.readFileSync(CSV_PATH, "utf8"));
  const hdr = matrix[0];
  const rows = matrix.slice(1).map((r) => {
    const obj: Record<string, string> = {};
    for (let i = 0; i < hdr.length; i++) obj[hdr[i]] = (r[i] ?? "").trim();
    return obj;
  });

  const lineupStr = rows.find((r) => r.Lineup && r.Lineup !== "-")?.Lineup || "";
  const lineup: LineupPlayerContext[] = lineupStr
    .replace(/^\d+\s+players:\s*/i, "")
    .split(",")
    .map((e) => e.trim())
    .map((e) => {
      const m = e.match(/^(\d+)\.\s+(.+?)\s+\(([^)]+)\)/);
      if (!m) return null;
      return {
        shirt: Number(m[1]),
        label: m[2].trim(),
        player_key: `OWN_${Number(m[1])}`,
        position_code: m[3].trim(),
        side: "own" as const,
      };
    })
    .filter(Boolean) as LineupPlayerContext[];

  const parseBool = (s: string) => s.toLowerCase() === "true" || s.toLowerCase() === "yes";
  const parseNum = (s: string) => (s && s !== "-" && Number.isFinite(Number(s)) ? Number(s) : null);
  const parsePlayerKey = (s: string) => {
    const m = s.match(/^(\d+)\./);
    return m ? `OWN_${Number(m[1])}` : undefined;
  };
  const parseTsMs = (ts: string) => {
    const m = ts.match(/^(\d+):(\d{2}):(\d{2})/);
    return m ? (Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 : 0;
  };

  const revisions: SnapshotRevisionRow[] = [];
  const terms = new Set<string>();
  let idSeq = 1;

  for (const r of rows) {
    const et = r["Event Type"];
    const actor = parsePlayerKey(r.Player);
    const periodMs = parseTsMs(r.Timestamp);
    const videoMs = 10_000 + periodMs;

    if (et === "Dispossessed" || et === "Foul Won") {
      const prev = revisions[revisions.length - 1];
      if (
        prev &&
        actor &&
        (prev.participants as any)?.actor === actor &&
        videoMs - prev.video_ms <= 15_000 &&
        (prev.term_code === "carry" || prev.term_code === "take_on")
      ) {
        (prev.context as any).ended_by = et === "Dispossessed" ? "dispossessed" : "foul_won";
      }
      continue;
    }

    let termCode: string | null = null;
    const qualifiers: Record<string, any> = {};

    if (et === "Ground Pass" || et === "High Pass" || et === "Low Pass") {
      termCode = "pass";
      qualifiers.height = et === "Ground Pass" ? "ground" : et === "High Pass" ? "high" : "low";
      qualifiers.outcome =
        r.Outcome === "Complete"
          ? "completed"
          : r.Outcome === "Out"
          ? "out"
          : "incomplete";
      qualifiers.restart =
        r["Pass Type"] === "Throw-in"
          ? "throw_in"
          : r["Pass Type"] === "Corner"
          ? "corner"
          : r["Pass Type"] === "Free Kick"
          ? "free_kick"
          : r["Pass Type"] === "Goal Kick"
          ? "goal_kick"
          : r["Pass Type"] === "Kick Off"
          ? "kick_off"
          : "none";
    } else if (et === "Carry") {
      termCode = "carry";
    } else if (et === "Shot") {
      termCode = "shot";
      qualifiers.outcome =
        r.Outcome === "Goal"
          ? "goal"
          : r.Outcome === "Saved"
          ? "saved"
          : r.Outcome === "Blocked"
          ? "blocked"
          : "off_target";
    } else if (et === "Interception") {
      termCode = "interception";
    } else if (et === "Ball Recovery") {
      termCode = "recovery";
    } else if (et === "Press") {
      termCode = "pressure";
    } else if (et === "Foul Commit") {
      termCode = "foul";
      qualifiers.card = r["Referee Decision"] === "Yellow Card" ? "yellow" : "none";
    } else if (et === "Duel" && r["Extra Info"] === "Aerial") {
      termCode = "aerial_duel";
    } else if (et === "Duel" && r["Extra Info"] === "Tackle") {
      termCode = "tackle";
    } else if (et === "Miss control") {
      termCode = "miscontrol";
    } else if (et === "Goal Keeper") {
      termCode = "gk_action";
    } else if (et === "Clearance") {
      termCode = "clearance";
    } else if (et === "Dribble") {
      termCode = "take_on";
    } else if (et === "Block") {
      termCode = "block";
    }

    if (!termCode) continue;
    terms.add(termCode);

    revisions.push({
      id: idSeq++,
      term_code: termCode,
      side: "own",
      period: 1,
      video_ms: videoMs,
      period_ms: periodMs,
      qualifiers,
      participants:
        termCode === "aerial_duel"
          ? { winner: actor, loser: "OPP_UNKNOWN" }
          : { actor },
      context: {
        formation: r.Formation !== "-" ? r.Formation : null,
        progressive: parseBool(r.Progressive),
        key_pass: parseBool(r["Key Pass"]),
        assist: parseBool(r.Assist),
        line_breaking: parseBool(r["Line-Breaking"]),
        final_third_entry: parseBool(r["Final Third Entry"]),
        penalty_box_entry: parseBool(r["Penalty Box Entry"]),
        danger_zone_entry: parseBool(r["Danger Zone Entry"]),
        high_recovery: parseBool(r["High Recovery"]),
        under_pressure: parseBool(r["Under Pressure"]),
        cross: parseBool(r.Cross),
        cross_type: r["Cross Type"] !== "-" ? r["Cross Type"] : null,
        pass_directionality: r["Pass Directionality"] !== "-" ? r["Pass Directionality"] : null,
        pass_distance: parseNum(r["Pass Distance"]),
        shot_distance: parseNum(r["Shot Distance"]),
      },
    });
  }

  return { revisions, lineup, coveredTerms: [...terms].sort() };
}

describe("Native Match Aggregation Engine (lib/qa/metrics.ts)", () => {
  it("is 100% deterministic (byte-identical JSON across runs, even with shuffled input)", () => {
    const { revisions, lineup, coveredTerms } = buildCsvFixture();
    const ctx = {
      match_id: 1,
      match_code: "CSV-VERIFY-MATCH",
      home_team: "G Club",
      away_team: "Levels Fc",
      snapshot_id: 10,
      content_sha256: "abc123",
      lineup,
      coverage: [{ side: "own", period: 1, term_codes: coveredTerms }],
    };

    const run1 = computeMatchMetrics(revisions, ctx);
    const run2 = computeMatchMetrics([...revisions].reverse(), ctx);
    expect(JSON.stringify(run1)).toBe(JSON.stringify(run2));
  });

  it("enforces coverage safety (R1/R2/R6/R7): uncovered halves and uncovered terms are null, never 0", () => {
    const revs: SnapshotRevisionRow[] = [
      {
        id: 1,
        term_code: "pass",
        side: "own",
        period: 1,
        video_ms: 15000,
        period_ms: 5000,
        qualifiers: { outcome: "completed", height: "ground", restart: "none" },
        participants: { actor: "OWN_10" },
        context: { progressive: true },
      },
    ];

    const out = computeMatchMetrics(revs, {
      match_id: 99,
      match_code: "COV_SAFE_TEST",
      coverage: [{ side: "own", period: 1, term_codes: ["pass"] }],
    });

    expect(out.match.coverage.periods_covered).toEqual([1]);
    expect(out.match.coverage.uncovered_periods).toEqual([2]);
    expect(out.match.coverage.by_half["1H"]).toBe(1);
    expect(out.match.coverage.by_half["2H"]).toBeNull();

    // Passing is covered, shooting & defensive terms are NOT covered -> null (never 0)
    expect(out.kpis.passing?.total).toBe(1);
    expect(out.kpis.shooting).toBeNull();
    expect(out.kpis.progression_and_penetration?.progressive_passes).toBe(1);
    expect(out.kpis.progression_and_penetration?.progressive_carries).toBeNull();
    expect(out.kpis.defending_and_pressing.tackles_total).toBeNull();
    expect(out.kpis.defending_and_pressing.interceptions).toBeNull();
    expect(out.kpis.defending_and_pressing.pressures_applied).toBeNull();
  });

  it("matches exact numeric parity against G_Club_Levels_Fc_20261122_Eyad_Jinno 1st.csv", () => {
    const { revisions, lineup, coveredTerms } = buildCsvFixture();
    const out = computeMatchMetrics(revisions, {
      match_id: 1,
      match_code: "CSV-VERIFY-MATCH",
      home_team: "G Club",
      away_team: "Levels Fc",
      snapshot_id: 1,
      content_sha256: "sha_csv",
      lineup,
      coverage: [{ side: "own", period: 1, term_codes: coveredTerms }],
    });

    expect(out.schema_version).toBe(DASHBOARD_SCHEMA_VERSION);
    expect(out.provenance.engine_version).toBe(ENGINE_VERSION);
    expect(out.provenance.methodology_status).toBe("pilot_local (mz-pilot-v0.1)");
    expect(out.provenance.snapshot_rule).toBe("qa_passed_v1");
    expect(out.provenance.coordinate_frame).toBe("mz105x68.tenant.v1 (mz-coords-v1)");

    expect(out.match.formation).toBe("4-3-3");
    expect(out.match.coverage.canonical_events).toBe(519);
    expect(out.match.coverage.by_half["1H"]).toBe(519);
    expect(out.match.coverage.by_half["2H"]).toBeNull();

    expect(out.kpis.passing?.total).toBe(257);
    expect(out.kpis.passing?.completed).toBe(196);
    expect(out.kpis.passing?.incomplete).toBe(55);
    expect(out.kpis.passing?.out).toBe(6);
    expect(out.kpis.passing?.completion_pct).toBe(76.26);

    expect(out.kpis.shooting?.total_shots).toBe(6);
    expect(out.kpis.shooting?.on_target).toBe(2);
    expect(out.kpis.shooting?.goals).toBe(0);

    expect(out.kpis.progression_and_penetration?.total_progressive_actions).toBe(49);
    expect(out.kpis.progression_and_penetration?.progressive_passes).toBe(40);
    expect(out.kpis.progression_and_penetration?.progressive_carries).toBe(9);
    expect(out.kpis.progression_and_penetration?.line_breaking_actions).toBe(32);
    expect(out.kpis.progression_and_penetration?.final_third_entries).toBe(23);
    expect(out.kpis.progression_and_penetration?.penalty_box_entries).toBe(32);
    expect(out.kpis.progression_and_penetration?.danger_zone_entries).toBe(19);
    expect(out.kpis.progression_and_penetration?.key_passes).toBe(4);
    expect(out.kpis.progression_and_penetration?.crosses?.total).toBe(9);

    expect(out.kpis.defending_and_pressing.under_pressure_events).toBe(47);
    expect(out.kpis.defending_and_pressing.pressures_applied).toBe(18);
    expect(out.kpis.defending_and_pressing.high_recoveries).toBe(14);
    expect(out.kpis.defending_and_pressing.interceptions).toBe(21);
    expect(out.kpis.defending_and_pressing.tackles_total).toBe(4);

    expect(out.players).toHaveLength(11);
    expect(out.players[0].shirt).toBe(5);
    expect(out.players[0].total_events).toBe(65);
  });
});

describe("POST & GET /api/qa op=run Integration", () => {
  const createdSessionHashes: string[] = [];
  let qaLeadToken = "";
  let annotatorToken = "";
  let qaLeadId = 0;
  let matchId = 0;
  let snapshotId = 0;
  let createdRunId = 0;

  beforeAll(async () => {
    for (const [email, role] of [
      ["qalead@mezzala.test", "qa_lead"],
      ["annotator1@mezzala.test", "annotator"],
    ] as const) {
      const u = await pool.query("SELECT id FROM users WHERE email = $1", [email]);
      const uid = u.rows[0].id;
      const raw = randomBytes(32).toString("hex");
      const hash = createHash("sha256").update(raw).digest("hex");
      createdSessionHashes.push(hash);
      await pool.query(
        `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, NOW() + interval '1 day')`,
        [hash, uid]
      );
      if (role === "qa_lead") {
        qaLeadToken = raw;
        qaLeadId = uid;
      } else {
        annotatorToken = raw;
      }
    }

    await withTenant(pool, "TEST-000", async (c) => {
      const m = await c.query(
        `INSERT INTO tg_match (club_id, code, match_date, competition)
         VALUES ('TEST-000', 'METRICS_API_MATCH', '2026-11-29', 'Metrics Cup') RETURNING id`
      );
      matchId = m.rows[0].id;

      await c.query(
        `INSERT INTO tg_lineup (club_id, match_id, side, version, shirt, label, player_key, position_code, starter)
         VALUES ('TEST-000', $1, 'own', 1, 10, 'Test Ten', 'OWN_10', 'CM', true)`,
        [matchId]
      );

      const p = await c.query(
        `INSERT INTO tagging_pass (club_id, match_id, user_id, purpose, blind, status)
         VALUES ('TEST-000', $1, $2, 'primary', false, 'submitted') RETURNING id`,
        [matchId, qaLeadId]
      );
      await c.query(
        `INSERT INTO tg_coverage (club_id, pass_id, side, period, term_codes)
         VALUES ('TEST-000', $1, 'own', 1, ARRAY['pass'])`,
        [p.rows[0].id]
      );

      const ann = await c.query(
        `INSERT INTO annotation (club_id, match_id, pass_id, kind, origin, client_op_id, created_by)
         VALUES ('TEST-000', $1, $2, 'event', 'human', 'METRICS_OP_1', $3) RETURNING id`,
        [matchId, p.rows[0].id, qaLeadId]
      );
      const rev = await c.query(
        `INSERT INTO annotation_revision
           (club_id, annotation_id, rev, state, term_code, side, video_ms, period, period_ms, qualifiers, participants, context, created_by)
         VALUES ('TEST-000', $1, 1, 'active', 'pass', 'own', 15000, 1, 5000, '{"outcome":"completed","height":"ground","restart":"none"}', '{"actor":"OWN_10"}', '{"progressive":true}', $2)
         RETURNING id`,
        [ann.rows[0].id, qaLeadId]
      );

      const snap = await c.query(
        `INSERT INTO event_snapshot (club_id, match_id, rule, revision_ids, content_sha256, manifest, created_by)
         VALUES ('TEST-000', $1, 'qa_passed_v1', $2, 'metrics_test_sha', '{}'::jsonb, $3) RETURNING id`,
        [matchId, [rev.rows[0].id], qaLeadId]
      );
      snapshotId = snap.rows[0].id;
    });
  });

  afterAll(async () => {
    const ownerPool = new pg.Pool({ connectionString: process.env.DATABASE_URL_OWNER });
    const client = await ownerPool.connect();
    try {
      await client.query("SET session_replication_role = replica;");
      if (createdRunId) {
        await client.query(
          `DELETE FROM audit_log WHERE club_id = 'TEST-000' AND action = 'ANALYSIS_RUN' AND entity_id = $1`,
          [String(createdRunId)]
        );
      }
      if (matchId) {
        await client.query(`DELETE FROM analysis_run WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM event_snapshot WHERE match_id = $1`, [matchId]);
        await client.query(
          `DELETE FROM annotation_revision WHERE annotation_id IN (SELECT id FROM annotation WHERE match_id = $1)`,
          [matchId]
        );
        await client.query(`DELETE FROM annotation WHERE match_id = $1`, [matchId]);
        await client.query(
          `DELETE FROM tg_coverage WHERE pass_id IN (SELECT id FROM tagging_pass WHERE match_id = $1)`,
          [matchId]
        );
        await client.query(`DELETE FROM tagging_pass WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tg_lineup WHERE match_id = $1`, [matchId]);
        await client.query(`DELETE FROM tg_match WHERE id = $1`, [matchId]);
      }
      if (createdSessionHashes.length > 0) {
        await client.query(`DELETE FROM sessions WHERE token_hash = ANY($1::text[])`, [createdSessionHashes]);
      }
      await client.query("SET session_replication_role = origin;");
    } finally {
      client.release();
      await ownerPool.end();
    }
  });

  it("refuses annotator (403) and lets qa_lead compute, persist, and retrieve analysis_run via POST & GET", async () => {
    const forbiddenRes = await POST(
      new Request("http://localhost:3601/api/qa", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3601",
          Cookie: `mz_session=${annotatorToken}`,
        },
        body: JSON.stringify({ club: "TEST-000", op: "run", snapshot_id: snapshotId }),
      })
    );
    expect(forbiddenRes.status).toBe(403);

    const postRes = await POST(
      new Request("http://localhost:3601/api/qa", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3601",
          Cookie: `mz_session=${qaLeadToken}`,
        },
        body: JSON.stringify({ club: "TEST-000", op: "run", snapshot_id: snapshotId }),
      })
    );
    expect(postRes.status).toBe(200);
    const postData = await postRes.json();
    createdRunId = Number(postData.run.id);
    expect(postData.run.status).toBe("done");
    expect(postData.run.engine_version).toBe("mz-metrics-ts@0.1");
    expect(postData.run.results.schema_version).toBe("mz-dashboard-match-v1.0");
    expect(postData.run.results.kpis.passing.completed).toBe(1);
    expect(postData.run.results.kpis.shooting).toBeNull();
    expect(postData.run.results.match.coverage.by_half["2H"]).toBeNull();

    // Retrieve by run_id
    const getByRun = await GET(
      new Request(`http://localhost:3601/api/qa?op=run&run_id=${createdRunId}&club=TEST-000`, {
        headers: { Cookie: `mz_session=${qaLeadToken}` },
      })
    );
    expect(getByRun.status).toBe(200);
    expect((await getByRun.json()).run.id).toBe(postData.run.id);

    // Retrieve latest by match_id
    const getByMatch = await GET(
      new Request(`http://localhost:3601/api/qa?op=run&match_id=${matchId}&club=TEST-000`, {
        headers: { Cookie: `mz_session=${qaLeadToken}` },
      })
    );
    expect(getByMatch.status).toBe(200);
    expect((await getByMatch.json()).run.id).toBe(postData.run.id);
  });
});
