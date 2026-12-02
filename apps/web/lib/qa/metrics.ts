// apps/web/lib/qa/metrics.ts
/**
 * Native MEZZALA Match Aggregation Engine (`mz-metrics-ts@0.1`)
 * Produces deterministic `mz-dashboard-match-v1.0` dashboard JSON from
 * frozen QA-passed `event_snapshot` revisions.
 *
 * Business & Coverage Safety Rules (R1, R2, R6, R7):
 * - Deterministic: identical revisions + context always produce byte-identical JSON.
 * - Coverage safety: uncovered halves and uncovered term metrics are returned as `null`
 *   (omitted), NEVER fabricated as `0`.
 */

export const DASHBOARD_SCHEMA_VERSION = "mz-dashboard-match-v1.0";
export const ENGINE_VERSION = "mz-metrics-ts@0.1";

export interface SnapshotRevisionRow {
  id: number | string;
  annotation_id?: number | string;
  term_code: string;
  side: "own" | "opp" | string;
  period: number;
  video_ms: number;
  video_end_ms?: number | null;
  period_ms?: number | null;
  qualifiers?: Record<string, any> | string | null;
  participants?: Record<string, any> | string | null;
  context?: Record<string, any> | string | null;
  x?: number | null;
  y?: number | null;
  end_x?: number | null;
  end_y?: number | null;
}

export interface LineupPlayerContext {
  player_key: string;
  shirt: number | null;
  label: string;
  position_code?: string | null;
  side?: "own" | "opp" | string;
}

export interface CoverageRowContext {
  side: "own" | "opp" | string;
  period: number;
  term_codes: string[];
}

export interface MatchMetricsContext {
  match_id: number;
  match_code?: string | null;
  match_date?: string | null;
  competition?: string | null;
  venue?: string | null;
  home_team?: string | null;
  away_team?: string | null;
  formation?: string | null;
  snapshot_id?: number;
  content_sha256?: string | null;
  lineup?: LineupPlayerContext[];
  coverage?: CoverageRowContext[];
}

function roundNum(v: number, decimals = 2): number {
  const f = 10 ** decimals;
  return Math.round(v * f) / f;
}

function pct(part: number, total: number): number {
  return total > 0 ? roundNum((part / total) * 100, 2) : 0;
}

function parseJsonField(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw) || {};
    } catch {
      return {};
    }
  }
  return typeof raw === "object" ? (raw as Record<string, any>) : {};
}

function sortedObject<T>(obj: Record<string, T>): Record<string, T> {
  const out: Record<string, T> = {};
  for (const k of Object.keys(obj).sort()) {
    out[k] = obj[k];
  }
  return out;
}

/**
 * Pure, deterministic match metrics computation from frozen QA-passed revisions.
 */
export function computeMatchMetrics(
  revisions: SnapshotRevisionRow[],
  context: MatchMetricsContext
) {
  // Sort revisions deterministically by (period, video_ms, id)
  const ordered = [...revisions].sort((a, b) => {
    const dp = Number(a.period || 1) - Number(b.period || 1);
    if (dp !== 0) return dp;
    const dv = Number(a.video_ms || 0) - Number(b.video_ms || 0);
    if (dv !== 0) return dv;
    return Number(a.id) - Number(b.id);
  });

  // Determine covered periods and covered terms from tg_coverage (falling back to observed if coverage not supplied)
  const coveredPeriodsSet = new Set<number>();
  const coveredTermsSet = new Set<string>();
  const hasExplicitCoverage = Array.isArray(context.coverage) && context.coverage.length > 0;

  if (hasExplicitCoverage) {
    for (const cov of context.coverage!) {
      if (Number.isInteger(Number(cov.period))) {
        coveredPeriodsSet.add(Number(cov.period));
      }
      if (Array.isArray(cov.term_codes)) {
        for (const tc of cov.term_codes) coveredTermsSet.add(String(tc));
      }
    }
  } else {
    for (const r of ordered) {
      coveredPeriodsSet.add(Number(r.period || 1));
      coveredTermsSet.add(String(r.term_code));
    }
  }

  const periodsCovered = [...coveredPeriodsSet].sort((a, b) => a - b);
  const uncoveredPeriods = [1, 2].filter((p) => !coveredPeriodsSet.has(p));
  const termsCovered = [...coveredTermsSet].sort();

  const isTermCovered = (term: string): boolean => {
    if (!hasExplicitCoverage && ordered.length === 0) return false;
    return coveredTermsSet.has(term);
  };

  // Estimate minutes covered from max period_ms per covered period
  const maxPeriodMsByPeriod = new Map<number, number>();
  let inferredFormation: string | null = context.formation || null;

  for (const r of ordered) {
    const p = Number(r.period || 1);
    if (r.period_ms !== null && r.period_ms !== undefined && Number.isFinite(Number(r.period_ms))) {
      const prevMax = maxPeriodMsByPeriod.get(p) ?? 0;
      if (Number(r.period_ms) > prevMax) maxPeriodMsByPeriod.set(p, Number(r.period_ms));
    }
    if (!inferredFormation) {
      const ctx = parseJsonField(r.context);
      if (ctx.formation && ctx.formation !== "-") {
        inferredFormation = String(ctx.formation);
      }
    }
  }

  let totalCoveredMs = 0;
  for (const ms of maxPeriodMsByPeriod.values()) totalCoveredMs += ms;
  const minutesCovered =
    maxPeriodMsByPeriod.size > 0 ? roundNum(totalCoveredMs / 60_000, 1) : null;

  // Half counts: uncovered halves MUST be null (never 0)
  const byHalf: Record<string, number | null> = {
    "1H": coveredPeriodsSet.has(1) ? 0 : null,
    "2H": coveredPeriodsSet.has(2) ? 0 : null,
  };

  // Passing accumulators
  let passCompleted = 0;
  let passIncomplete = 0;
  let passOut = 0;
  let passTotal = 0;
  const passByHeight = { ground: 0, low: 0, high: 0 };
  const passByDirection: Record<string, number> = { Forward: 0, Lateral: 0, Backward: 0 };
  const passByRestart: Record<string, number> = {
    none: 0,
    throw_in: 0,
    free_kick: 0,
    corner: 0,
    goal_kick: 0,
    kick_off: 0,
  };
  const passDistances: number[] = [];

  // Shooting accumulators
  let shotsTotal = 0;
  let shotsOnTarget = 0;
  let shotsGoals = 0;
  let shotsSaved = 0;
  let shotsBlocked = 0;
  let shotsOffTarget = 0;
  const shotDistances: number[] = [];

  // Progression & penetration accumulators
  let progTotal = 0;
  let progPasses = 0;
  let progCarries = 0;
  let lineBreaking = 0;
  let finalThirdEntries = 0;
  let penaltyBoxEntries = 0;
  let dangerZoneEntries = 0;
  let keyPasses = 0;
  let assists = 0;
  let crossesTotal = 0;
  const crossesByType: Record<string, number> = {};

  // Defending & pressing accumulators
  let underPressureEvents = 0;
  let pressuresApplied = 0;
  let highRecoveries = 0;
  let ballRecoveries = 0;
  let interceptions = 0;
  let tacklesTotal = 0;
  let clearances = 0;
  let blocks = 0;
  let aerialDuels = 0;
  let foulsCommitted = 0;
  let yellowCards = 0;

  // Per-player map seeded from own lineup (when provided)
  interface PlayerAgg {
    player_key: string;
    shirt: number | null;
    name: string;
    position: string | null;
    tactical_role: string | null;
    total_events: number;
    passes: { completed: number; attempted: number; completion_pct: number };
    progression: {
      progressive_passes: number;
      progressive_carries: number;
      line_breaking: number;
      final_third_entries: number;
      penalty_box_entries: number;
      danger_zone_entries: number;
      key_passes: number;
    };
    defensive: {
      tackles: number;
      interceptions: number;
      recoveries: number;
      clearances: number;
      blocks: number;
      aerial_duels: number;
      pressures: number;
    };
    turnovers: { total: number; dispossessed: number; miscontrols: number };
    gk_actions: number;
  }

  const makePlayer = (
    player_key: string,
    shirt: number | null,
    name: string,
    position: string | null
  ): PlayerAgg => ({
    player_key,
    shirt,
    name,
    position,
    tactical_role: position,
    total_events: 0,
    passes: { completed: 0, attempted: 0, completion_pct: 0 },
    progression: {
      progressive_passes: 0,
      progressive_carries: 0,
      line_breaking: 0,
      final_third_entries: 0,
      penalty_box_entries: 0,
      danger_zone_entries: 0,
      key_passes: 0,
    },
    defensive: {
      tackles: 0,
      interceptions: 0,
      recoveries: 0,
      clearances: 0,
      blocks: 0,
      aerial_duels: 0,
      pressures: 0,
    },
    turnovers: { total: 0, dispossessed: 0, miscontrols: 0 },
    gk_actions: 0,
  });

  const playerMap = new Map<string, PlayerAgg>();
  for (const lp of context.lineup || []) {
    if (lp.side && lp.side !== "own") continue;
    playerMap.set(
      lp.player_key,
      makePlayer(lp.player_key, lp.shirt ?? null, lp.label || lp.player_key, lp.position_code ?? null)
    );
  }

  for (const r of ordered) {
    const q = parseJsonField(r.qualifiers);
    const p = parseJsonField(r.participants);
    const ctx = parseJsonField(r.context);

    const halfKey = Number(r.period) === 2 ? "2H" : "1H";
    if (byHalf[halfKey] !== null) {
      byHalf[halfKey] = (byHalf[halfKey] ?? 0) + 1;
    }

    const actorKey =
      (p.actor && String(p.actor)) || (p.winner && String(p.winner)) || null;
    let pl: PlayerAgg | null = null;
    if (actorKey && r.side === "own") {
      pl = playerMap.get(actorKey) ?? null;
      if (!pl) {
        const shirtMatch = actorKey.match(/^OWN_(\d+)$/);
        pl = makePlayer(
          actorKey,
          shirtMatch ? Number(shirtMatch[1]) : null,
          ctx.player_name ? String(ctx.player_name) : actorKey,
          ctx.tactical_position ? String(ctx.tactical_position) : null
        );
        playerMap.set(actorKey, pl);
      }
      pl.total_events++;
    }

    // Tactical context flags
    if (ctx.progressive === true) {
      progTotal++;
      if (r.term_code === "pass") {
        progPasses++;
        if (pl) pl.progression.progressive_passes++;
      } else if (r.term_code === "carry") {
        progCarries++;
        if (pl) pl.progression.progressive_carries++;
      }
    }
    if (ctx.line_breaking === true) {
      lineBreaking++;
      if (pl) pl.progression.line_breaking++;
    }
    if (ctx.final_third_entry === true) {
      finalThirdEntries++;
      if (pl) pl.progression.final_third_entries++;
    }
    if (ctx.penalty_box_entry === true) {
      penaltyBoxEntries++;
      if (pl) pl.progression.penalty_box_entries++;
    }
    if (ctx.danger_zone_entry === true) {
      dangerZoneEntries++;
      if (pl) pl.progression.danger_zone_entries++;
    }
    if (ctx.key_pass === true) {
      keyPasses++;
      if (pl) pl.progression.key_passes++;
    }
    if (ctx.assist === true) assists++;
    if (ctx.cross === true || q.cross === "yes") {
      crossesTotal++;
      const cType = ctx.cross_type ? String(ctx.cross_type) : "Unspecified";
      crossesByType[cType] = (crossesByType[cType] || 0) + 1;
    }
    if (ctx.under_pressure === true || q.under_pressure_observed === "yes") {
      underPressureEvents++;
    }
    if (ctx.high_recovery === true) {
      highRecoveries++;
    }
    if (ctx.ended_by === "dispossessed" && pl) {
      pl.turnovers.dispossessed++;
      pl.turnovers.total++;
    }

    // Term-specific metrics
    switch (r.term_code) {
      case "pass": {
        passTotal++;
        if (q.outcome === "completed") passCompleted++;
        else if (q.outcome === "out") passOut++;
        else passIncomplete++;

        const h = String(q.height || "ground");
        if (h === "ground" || h === "low" || h === "high") passByHeight[h]++;

        if (ctx.pass_directionality && Object.hasOwn(passByDirection, String(ctx.pass_directionality))) {
          passByDirection[String(ctx.pass_directionality)]++;
        }

        const rst = String(q.restart || "none");
        if (Object.hasOwn(passByRestart, rst)) passByRestart[rst]++;

        if (typeof ctx.pass_distance === "number" && Number.isFinite(ctx.pass_distance)) {
          passDistances.push(ctx.pass_distance);
        }

        if (pl) {
          pl.passes.attempted++;
          if (q.outcome === "completed") pl.passes.completed++;
        }
        break;
      }
      case "shot": {
        shotsTotal++;
        if (q.outcome === "goal") {
          shotsGoals++;
          shotsOnTarget++;
        } else if (q.outcome === "saved") {
          shotsSaved++;
          shotsOnTarget++;
        } else if (q.outcome === "blocked") {
          shotsBlocked++;
        } else {
          shotsOffTarget++;
        }
        if (typeof ctx.shot_distance === "number" && Number.isFinite(ctx.shot_distance)) {
          shotDistances.push(ctx.shot_distance);
        }
        break;
      }
      case "tackle":
        tacklesTotal++;
        if (pl) pl.defensive.tackles++;
        break;
      case "interception":
        interceptions++;
        if (pl) pl.defensive.interceptions++;
        break;
      case "recovery":
        ballRecoveries++;
        if (pl) pl.defensive.recoveries++;
        break;
      case "clearance":
        clearances++;
        if (pl) pl.defensive.clearances++;
        break;
      case "block":
        blocks++;
        if (pl) pl.defensive.blocks++;
        break;
      case "aerial_duel":
        aerialDuels++;
        if (pl) pl.defensive.aerial_duels++;
        break;
      case "foul":
        foulsCommitted++;
        if (q.card === "yellow" || q.card === "second_yellow") yellowCards++;
        break;
      case "pressure":
        pressuresApplied++;
        if (pl) pl.defensive.pressures++;
        break;
      case "miscontrol":
        if (pl) {
          pl.turnovers.miscontrols++;
          pl.turnovers.total++;
        }
        break;
      case "gk_action":
        if (pl) pl.gk_actions++;
        break;
    }
  }

  // Finalize player leaderboard (sorted deterministically)
  const players = [...playerMap.values()]
    .map((pl) => ({
      ...pl,
      passes: {
        ...pl.passes,
        completion_pct: pct(pl.passes.completed, pl.passes.attempted),
      },
    }))
    .sort((a, b) => {
      if (b.total_events !== a.total_events) return b.total_events - a.total_events;
      const sa = a.shirt ?? 999;
      const sb = b.shirt ?? 999;
      if (sa !== sb) return sa - sb;
      return a.player_key.localeCompare(b.player_key);
    });

  const periodsLabel =
    periodsCovered.length > 0
      ? periodsCovered.map((p) => `${p}H`).join("+")
      : "uncovered";

  const avgPassDist =
    passDistances.length > 0
      ? roundNum(passDistances.reduce((a, b) => a + b, 0) / passDistances.length, 2)
      : null;
  const avgShotDist =
    shotDistances.length > 0
      ? roundNum(shotDistances.reduce((a, b) => a + b, 0) / shotDistances.length, 2)
      : null;

  const passingCovered = isTermCovered("pass");
  const shootingCovered = isTermCovered("shot");
  const progressionCovered = isTermCovered("pass") || isTermCovered("carry");

  return {
    schema_version: DASHBOARD_SCHEMA_VERSION,
    provenance: {
      source_label: `Match data · ${context.match_code || `Match #${context.match_id}`} (${periodsLabel})`,
      methodology_status: "pilot_local (mz-pilot-v0.1)",
      engine_version: ENGINE_VERSION,
      snapshot_rule: "qa_passed_v1",
      coordinate_frame: "mz105x68.tenant.v1 (mz-coords-v1)",
    },
    match: {
      match_id: context.match_id,
      code: context.match_code ?? null,
      match_date: context.match_date ?? null,
      competition: context.competition ?? null,
      venue: context.venue ?? null,
      home_team: context.home_team ?? null,
      away_team: context.away_team ?? null,
      formation: inferredFormation,
      snapshot_id: context.snapshot_id ?? null,
      content_sha256: context.content_sha256 ?? null,
      coverage: {
        periods_covered: periodsCovered,
        uncovered_periods: uncoveredPeriods,
        minutes_covered: minutesCovered,
        canonical_events: ordered.length,
        terms_covered: termsCovered,
        by_half: byHalf,
      },
    },
    kpis: {
      passing: passingCovered
        ? {
            completed: passCompleted,
            incomplete: passIncomplete,
            out: passOut,
            total: passTotal,
            completion_pct: pct(passCompleted, passTotal),
            avg_distance_m: avgPassDist,
            by_height: passByHeight,
            by_direction: passByDirection,
            by_restart: passByRestart,
          }
        : null,
      shooting: shootingCovered
        ? {
            total_shots: shotsTotal,
            on_target: shotsOnTarget,
            goals: shotsGoals,
            saved: shotsSaved,
            blocked: shotsBlocked,
            off_target: shotsOffTarget,
            avg_distance_m: avgShotDist,
          }
        : null,
      progression_and_penetration: progressionCovered
        ? {
            total_progressive_actions: progTotal,
            progressive_passes: passingCovered ? progPasses : null,
            progressive_carries: isTermCovered("carry") ? progCarries : null,
            line_breaking_actions: lineBreaking,
            final_third_entries: finalThirdEntries,
            penalty_box_entries: penaltyBoxEntries,
            danger_zone_entries: dangerZoneEntries,
            key_passes: passingCovered ? keyPasses : null,
            assists: passingCovered ? assists : null,
            crosses: passingCovered
              ? { total: crossesTotal, by_type: sortedObject(crossesByType) }
              : null,
          }
        : null,
      defending_and_pressing: {
        under_pressure_events: ordered.length > 0 ? underPressureEvents : null,
        pressures_applied: isTermCovered("pressure") ? pressuresApplied : null,
        high_recoveries: isTermCovered("recovery") || isTermCovered("interception") ? highRecoveries : null,
        ball_recoveries: isTermCovered("recovery") ? ballRecoveries : null,
        interceptions: isTermCovered("interception") ? interceptions : null,
        tackles_total: isTermCovered("tackle") ? tacklesTotal : null,
        clearances: isTermCovered("clearance") ? clearances : null,
        blocks: isTermCovered("block") ? blocks : null,
        aerial_duels: isTermCovered("aerial_duel") ? aerialDuels : null,
        fouls_committed: isTermCovered("foul") ? foulsCommitted : null,
        yellow_cards: isTermCovered("foul") ? yellowCards : null,
      },
    },
    players,
  };
}
