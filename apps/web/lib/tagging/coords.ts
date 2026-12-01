// apps/web/lib/tagging/coords.ts
/**
 * MEZZALA Pitch Coordinate Canonicalization (TG-ENG-09 / BL-004 / D-32).
 *
 * Canonical frame: 105m x 68m pitch where `own` ALWAYS attacks left-to-right
 * (toward x = 105), with y = 0 on the left touchline (top of diagram in L->R view).
 *
 * `direction` is `own`'s attacking direction on screen (`tg_direction.own_attack`):
 *   - "left_to_right": screen matches canonical frame -> (x, y) unchanged
 *   - "right_to_left": screen is rotated 180 deg -> (105 - x, 68 - y)
 *
 * Both `own` and `opp` events share the same match-level canonical frame (opponent
 * events are NOT double-flipped).
 */

export const COORDS_VERSION = "mz-coords-v1";
export const PITCH_LENGTH = 105;
export const PITCH_WIDTH = 68;

export type AttackDirection = "left_to_right" | "right_to_left";
export type PitchSide = "own" | "opp";

export interface Point2D {
  x: number;
  y: number;
}

function roundCoord(v: number): number {
  return Math.round(v * 1000) / 1000;
}

export function isValidPitchCoord(x: number, y: number): boolean {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    x >= 0 &&
    x <= PITCH_LENGTH &&
    y >= 0 &&
    y <= PITCH_WIDTH
  );
}

/**
 * Convert a diagram click (x, y) into canonical pitch coordinates (105x68, own attacks -> 105).
 * Both `own` and `opp` events transform strictly by `own`'s screen attack direction so opponent
 * events are never double-flipped.
 */
export function toCanon(
  x: number,
  y: number,
  direction: AttackDirection,
  _side: PitchSide
): Point2D {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new Error("toCanon: coordinates must be finite numbers");
  }
  if (direction === "right_to_left") {
    return {
      x: roundCoord(PITCH_LENGTH - x),
      y: roundCoord(PITCH_WIDTH - y),
    };
  }
  return {
    x: roundCoord(x),
    y: roundCoord(y),
  };
}

/**
 * Inverse of `toCanon`: map canonical pitch coordinates back to diagram screen coordinates.
 */
export function toDiagram(
  cx: number,
  cy: number,
  direction: AttackDirection,
  side: PitchSide
): Point2D {
  return toCanon(cx, cy, direction, side);
}
