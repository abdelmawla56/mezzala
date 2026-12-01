import { describe, it, expect } from "vitest";
import { toCanon, toDiagram, isValidPitchCoord, PITCH_LENGTH, PITCH_WIDTH } from "../lib/tagging/coords";

describe("TG-ENG-09: Pitch Coordinate Canonicalization (toCanon / toDiagram)", () => {
  it("maps all 4 cases (2 directions x 2 sides) without double-flipping opponent events", () => {
    // 1. left_to_right + own -> identity
    expect(toCanon(20, 10, "left_to_right", "own")).toEqual({ x: 20, y: 10 });
    // 2. left_to_right + opp -> identity (same match frame, NOT flipped)
    expect(toCanon(20, 10, "left_to_right", "opp")).toEqual({ x: 20, y: 10 });
    // 3. right_to_left + own -> 180-deg rotation
    expect(toCanon(20, 10, "right_to_left", "own")).toEqual({ x: 85, y: 58 });
    // 4. right_to_left + opp -> same 180-deg rotation (NOT double-flipped back to 20,10)
    expect(toCanon(20, 10, "right_to_left", "opp")).toEqual({ x: 85, y: 58 });
  });

  it("golden corner test: same physical attacking corner in 1H and 2H maps to identical canonical coords", () => {
    // 1H: own attacks left_to_right -> own attacking right corner on screen is (105, 68)
    const firstHalfCorner = toCanon(PITCH_LENGTH, PITCH_WIDTH, "left_to_right", "own");
    // 2H: teams swap ends (right_to_left) -> same attacking right corner on screen is (0, 0)
    const secondHalfCorner = toCanon(0, 0, "right_to_left", "own");

    expect(firstHalfCorner).toEqual({ x: 105, y: 68 });
    expect(secondHalfCorner).toEqual(firstHalfCorner);
  });

  it("toDiagram is the exact inverse of toCanon for all 4 combinations", () => {
    for (const dir of ["left_to_right", "right_to_left"] as const) {
      for (const side of ["own", "opp"] as const) {
        const canon = toCanon(33.5, 19.25, dir, side);
        expect(toDiagram(canon.x, canon.y, dir, side)).toEqual({ x: 33.5, y: 19.25 });
      }
    }
  });

  it("validates pitch bounds 0..105 x 0..68", () => {
    expect(isValidPitchCoord(0, 0)).toBe(true);
    expect(isValidPitchCoord(105, 68)).toBe(true);
    expect(isValidPitchCoord(-0.1, 10)).toBe(false);
    expect(isValidPitchCoord(106, 10)).toBe(false);
    expect(isValidPitchCoord(50, 69)).toBe(false);
    expect(isValidPitchCoord(NaN, 10)).toBe(false);
  });
});
