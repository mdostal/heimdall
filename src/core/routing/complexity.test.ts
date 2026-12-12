// PANT-2324: complexity_routing validation and the Fable pacing curve.
import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeFablePace, parseComplexity, validateComplexityPolicy, ComplexityConfigError, DEFAULT_PACING_POLICY } from "./complexity.js";
import type { LaneLimit } from "../limits.js";

const NOW = new Date("2026-12-12T12:00:00Z");

function fableLimit(used: number | null, resetsInHours: number | null, state: LaneLimit["state"] = "available"): LaneLimit {
  return {
    lane_id: "sub",
    kind: "weekly_model:claude-fable-5-2",
    scope: "model",
    model: "claude-fable-5-2",
    state,
    used_percent: used,
    resets_at: resetsInHours === null ? null : new Date(NOW.getTime() + resetsInHours * 3_600_000).toISOString(),
    reason: null,
    source: "active_probe",
    observed_at: NOW.toISOString(),
  };
}

const SECTION = {
  fable_model: "claude-fable-5-2",
  opus_model: "claude-opus-5-5",
  work_classes: { build: { standard: "opus", complex: "fable" } },
};

test("complexity: parseComplexity defaults to standard and rejects unknown values", () => {
  assert.equal(parseComplexity(undefined), "standard");
  assert.equal(parseComplexity(null), "standard");
  assert.equal(parseComplexity(""), "standard");
  assert.equal(parseComplexity(" Complex "), "complex");
  assert.equal(parseComplexity("standard"), "standard");
  assert.equal(parseComplexity("hard"), null);
  assert.equal(parseComplexity(3), null);
});

test("complexity: an absent section is off; a valid one gets pacing defaults", () => {
  assert.equal(validateComplexityPolicy(undefined), null);
  const policy = validateComplexityPolicy(SECTION)!;
  assert.equal(policy.enabled, true);
  assert.deepEqual(policy.pacing, DEFAULT_PACING_POLICY);
  assert.deepEqual(policy.paid_lanes, []);
  assert.deepEqual(policy.work_classes.build, { standard: "opus", complex: "fable" });
});

test("complexity: invalid sections fail validation", () => {
  const bad: unknown[] = [
    { ...SECTION, fable_model: "" },
    { ...SECTION, opus_model: SECTION.fable_model },
    { ...SECTION, work_classes: {} },
    { ...SECTION, work_classes: { build: { standard: "sonnet", complex: "fable" } } },
    { ...SECTION, work_classes: { build: { complex: "fable" } } },
    { ...SECTION, work_classes: { build: { standard: "opus", complex: "fable", hard: "fable" } } },
    { ...SECTION, paid_lanes: "lane" },
    { ...SECTION, pacing: { window_hours: 0 } },
    { ...SECTION, pacing: { slack_percent: 150 } },
    { ...SECTION, pacing: { curve: "linear" } },
    { ...SECTION, extra: true },
  ];
  for (const section of bad) assert.throws(() => validateComplexityPolicy(section), ComplexityConfigError, JSON.stringify(section));
});

test("complexity: pace follows the linear curve plus slack across the week", () => {
  // Day 1 of 7 (reset in 6 days): ~14.3% elapsed, so up to ~19.3% allowed.
  const early = judgeFablePace(fableLimit(30, 144), DEFAULT_PACING_POLICY, NOW);
  assert.equal(early.basis, "paced");
  assert.equal(early.over_pace, true);
  assert.ok(early.allowed_percent! > 19 && early.allowed_percent! < 20);
  assert.equal(judgeFablePace(fableLimit(15, 144), DEFAULT_PACING_POLICY, NOW).over_pace, false);
  // Last day: almost everything is allowed.
  assert.equal(judgeFablePace(fableLimit(90, 12), DEFAULT_PACING_POLICY, NOW).over_pace, false);
});

test("complexity: curve_exponent below 1 front-loads the allowance", () => {
  const frontLoaded = { ...DEFAULT_PACING_POLICY, curve_exponent: 0.5 };
  assert.equal(judgeFablePace(fableLimit(30, 144), frontLoaded, NOW).over_pace, false);
});

test("complexity: unknown used_percent or resets_at, no limit, or pacing off never reads as over pace", () => {
  assert.deepEqual(
    [
      judgeFablePace(fableLimit(null, 144), DEFAULT_PACING_POLICY, NOW),
      judgeFablePace(fableLimit(90, null), DEFAULT_PACING_POLICY, NOW),
      judgeFablePace(undefined, DEFAULT_PACING_POLICY, NOW),
      judgeFablePace(fableLimit(90, 144), { ...DEFAULT_PACING_POLICY, enabled: false }, NOW),
    ].map((pace) => [pace.basis, pace.over_pace, pace.allowed_percent]),
    [
      ["used_percent_unknown", false, null],
      ["resets_at_unknown", false, null],
      ["no_limit_reported", false, null],
      ["pacing_disabled", false, null],
    ],
  );
});
