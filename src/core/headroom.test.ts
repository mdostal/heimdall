// PANT-2107 (PANT-828 Q4): headroom inferred from provider-reported limits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { getLaneHeadroom, resolveLaneHeadroom } from "./headroom.js";
import type { LaneLimit } from "./limits.js";
import { StateStore } from "./state-store.js";

const NOW = new Date("2026-12-08T12:00:00Z");
const LATER = "2026-12-08T15:00:00Z";
const EARLIER = "2026-12-08T11:00:00Z";

function limit(overrides: Partial<LaneLimit>): LaneLimit {
  return {
    lane_id: "claude@a",
    kind: "five_hour",
    scope: "account",
    model: null,
    state: "available",
    used_percent: null,
    resets_at: null,
    reason: null,
    source: "active_probe",
    observed_at: NOW.toISOString(),
    ...overrides,
  };
}

function resolve(limits: LaneLimit[], manual: number | null = null, declared = 10000) {
  return resolveLaneHeadroom({ declared_headroom: declared, manual_headroom: manual, limits, now: NOW });
}

test("PANT-2107: a reported used_percent drives headroom (configured budget x share left)", () => {
  const result = resolve([limit({ used_percent: 75, resets_at: LATER })]);
  assert.equal(result.headroom_source, "inferred");
  assert.equal(result.inferred_headroom, 2500);
  assert.equal(result.effective_headroom, 2500);
  assert.deepEqual(result.inferred_from, { kind: "five_hour", used_percent: 75, resets_at: LATER });
});

test("PANT-2107: the tightest live account limit wins", () => {
  const result = resolve([
    limit({ kind: "five_hour", used_percent: 30 }),
    limit({ kind: "weekly_all_models", used_percent: 90 }),
  ]);
  assert.equal(result.inferred_from?.kind, "weekly_all_models");
  assert.equal(result.effective_headroom, 1000);
});

test("PANT-2107: the inferred value scales the manual budget when one is set", () => {
  const result = resolve([limit({ used_percent: 50 })], 4000);
  assert.equal(result.configured_headroom, 4000);
  assert.equal(result.manual_headroom, 4000);
  assert.equal(result.effective_headroom, 2000);
  assert.equal(result.headroom_source, "inferred");
});

test("PANT-2107: an exhausted limit with no percent means nothing is left", () => {
  const result = resolve([limit({ state: "exhausted", used_percent: null, resets_at: LATER })]);
  assert.equal(result.effective_headroom, 0);
  assert.equal(result.inferred_from?.used_percent, 100);
});

test("PANT-2107: null limits fall back to the manual value", () => {
  const result = resolve([limit({ used_percent: null }), limit({ kind: "weekly_all_models", state: "unknown" })], 4000);
  assert.equal(result.headroom_source, "manual");
  assert.equal(result.inferred_headroom, null);
  assert.equal(result.inferred_from, null);
  assert.equal(result.effective_headroom, 4000);
});

test("PANT-2107: no limits and no manual value fall back to the declared default", () => {
  const result = resolve([], null, 50000);
  assert.equal(result.headroom_source, "default");
  assert.equal(result.effective_headroom, 50000);
  assert.equal(result.inferred_headroom, null);
});

test("PANT-2107: a limit whose resets_at has passed is ignored", () => {
  const expired = resolve([limit({ used_percent: 95, resets_at: EARLIER })], 4000);
  assert.equal(expired.headroom_source, "manual");
  assert.equal(expired.effective_headroom, 4000);

  const exhaustedExpired = resolve([limit({ state: "exhausted", used_percent: 100, resets_at: EARLIER })]);
  assert.equal(exhaustedExpired.headroom_source, "default");

  // An expired limit does not hide a live one.
  const mixed = resolve([
    limit({ kind: "five_hour", used_percent: 99, resets_at: EARLIER }),
    limit({ kind: "weekly_all_models", used_percent: 20, resets_at: LATER }),
  ]);
  assert.equal(mixed.inferred_from?.kind, "weekly_all_models");
  assert.equal(mixed.effective_headroom, 8000);
});

test("PANT-2107: a per-model cap does not shrink the lane's headroom (model swap handles it)", () => {
  const result = resolve([
    limit({ kind: "weekly_model:claude-fable-5-2", scope: "model", model: "claude-fable-5-2", state: "exhausted", resets_at: LATER }),
  ]);
  assert.equal(result.headroom_source, "default");
  assert.equal(result.effective_headroom, 10000);
});

test("PANT-2107: getLaneHeadroom reads stored limits and the manual value", () => {
  const store = new StateStore(":memory:");
  try {
    store.upsertLane({ lane_id: "claude@a", provider: "claude", credential_ref: "T" });
    assert.equal(getLaneHeadroom({ lane_id: "claude@a", headroom: 10000 }, store, NOW).headroom_source, "default");
    store.setManualHeadroom("claude@a", 2000);
    assert.equal(getLaneHeadroom({ lane_id: "claude@a", headroom: 10000 }, store, NOW).effective_headroom, 2000);
    store.recordLimit(
      "claude@a",
      { kind: "five_hour", scope: "account", model: null, state: "available", used_percent: 40, resets_at: LATER, reason: null },
      "active_probe",
      NOW.toISOString(),
    );
    const result = getLaneHeadroom({ lane_id: "claude@a", headroom: 10000 }, store, NOW);
    assert.equal(result.headroom_source, "inferred");
    assert.equal(result.effective_headroom, 1200);
  } finally {
    store.close();
  }
});
