// apps/web/tests/time.test.ts
import { describe, it, expect } from "vitest";
import { derive, type SyncAnchor } from "../lib/tagging/time.ts";

describe("derive(video_ms, anchors) Pure Sync Derivation (Pack §4.3, time.ts:14-20)", () => {
  const matchAnchors: SyncAnchor[] = [
    // Period 1 Kickoff at 10,000 ms video
    { period: 1, kind: "kickoff", video_ms: 10000, period_ms: 0 },
    // Cut in transmission: Period 1 Resumes at 25,000 ms video, clock was at 12,000 ms
    { period: 1, kind: "resume", video_ms: 25000, period_ms: 12000 },
    // Period 1 Ends at 55,000 ms video
    { period: 1, kind: "period_end", video_ms: 55000, period_ms: 42000 },

    // Period 2 Tie-break scenario: Period 1 end and Period 2 kickoff at identical timestamp 60,000 ms
    { period: 1, kind: "period_end", video_ms: 60000, period_ms: 45000 },
    { period: 2, kind: "kickoff", video_ms: 60000, period_ms: 0 }, // Second half starting at period_ms 0

    // Period 2 Normal scenario: Period 2 regular play
    { period: 2, kind: "period_end", video_ms: 105000, period_ms: 45000 },
  ];

  const testCases: Array<{
    rule: string;
    video_ms: number;
    expected: number | null;
    reason: string;
    citation: string;
  }> = [
    {
      rule: "before any anchor",
      video_ms: 5000,
      expected: null,
      reason: "Video timestamp precedes any kickoff anchor (pre-match / out of play)",
      citation: "Pack §4.3 (time.ts:14)",
    },
    {
      rule: "single anchor (period 1 in-play)",
      video_ms: 15000,
      expected: 5000,
      reason: "10000ms kickoff + (15000 - 10000) = 5000ms period elapsed",
      citation: "Pack §4.3 (time.ts:15)",
    },
    {
      rule: "resume anchor after cut",
      video_ms: 27000,
      expected: 14000,
      reason: "25000ms resume at 12000ms + (27000 - 25000) = 14000ms period elapsed",
      citation: "Pack §4.3 (time.ts:16)",
    },
    {
      rule: "null in the gap (half-time / between period_end and next kickoff)",
      video_ms: 58000,
      expected: null,
      reason: "Between period 1 end (55000ms) and period 2 kickoff (60000ms)",
      citation: "Pack §4.3 (time.ts:17)",
    },
    {
      rule: "tie-break at equal video_ms",
      video_ms: 60000,
      expected: 0,
      reason: "At 60000ms, period 2 kickoff beats period 1 end, evaluating to period_ms 0",
      citation: "Pack §4.3 (time.ts:18)",
    },
    {
      rule: "second half starting at period_ms 0",
      video_ms: 65000,
      expected: 5000,
      reason: "Period 2 kickoff at 60000ms (period_ms 0) + (65000 - 60000) = 5000ms",
      citation: "Pack §4.3 (time.ts:19-20)",
    },
    {
      rule: "post-match gap after final whistle",
      video_ms: 110000,
      expected: null,
      reason: "Following period 2 end at 105000ms, match is concluded (returns null)",
      citation: "Pack §4.3 (time.ts:20)",
    },
  ];

  it.each(testCases)(
    "$rule: at video_ms=$video_ms -> expected $expected ($citation)",
    ({ video_ms, expected, reason }) => {
      const result = derive(video_ms, matchAnchors);
      expect(result, reason).toBe(expected);
    }
  );
});
