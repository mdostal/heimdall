// heimdall#136 (PANT-4625): the class routing step of route contract v2.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyClassRouting, QUEUE_POLL_INTERVAL_MS, raiseFloor, type ClassRoutingInput, type TieredLane } from "./class-routing.js";
import { DEFAULT_PREMIUM_RESERVE, type ResolvedClassPolicy, type Tier } from "./class-policy.js";

const NOW = new Date("2026-12-31T12:00:00.000Z");

function lane(lane_id: string, tier: Tier): TieredLane<string> {
  return { lane: lane_id, lane_id, tier };
}

const OPUS = lane("opus", "premium");
const SONNET = lane("sonnet", "standard");
const HAIKU = lane("haiku", "economy");

const PREMIUM_QUEUE: ResolvedClassPolicy = {
  work_class: "incident", tier_floor: "premium", tier_prefer: "premium", on_unavailable: "queue", max_wait: null, downgrade_to: null, free_form: false,
};
const STANDARD_DOWNGRADE: ResolvedClassPolicy = {
  work_class: "research", tier_floor: "standard", tier_prefer: "premium", on_unavailable: "downgrade", max_wait: null, downgrade_to: "standard", free_form: false,
};
const P1_DOWNGRADE_AFTER: ResolvedClassPolicy = {
  ...STANDARD_DOWNGRADE, on_unavailable: "downgrade_after", max_wait: 30 * 60_000,
};
const FREE_FORM: ResolvedClassPolicy = {
  work_class: "docs", tier_floor: "economy", tier_prefer: "standard", on_unavailable: "queue", max_wait: null, downgrade_to: null, free_form: true,
};

function run(overrides: Partial<ClassRoutingInput<string>> & Pick<ClassRoutingInput<string>, "rule" | "candidates">) {
  return applyClassRouting<string>({
    inScope: [OPUS, SONNET, HAIKU],
    observedResetAt: () => null,
    observedUsedPercent: () => null,
    premiumReserve: DEFAULT_PREMIUM_RESERVE,
    now: NOW,
    ...overrides,
  });
}

test("heimdall#136: a premium lane up routes premium", () => {
  const out = run({ rule: PREMIUM_QUEUE, candidates: [OPUS, SONNET, HAIKU] });
  assert.equal(out.verdict, "route");
  assert.deepEqual(out.candidates, ["opus"]);
  assert.equal(out.tier_target, "premium");
  assert.equal(out.retry_after, null);
});

test("heimdall#136: a premium floor with no premium candidate queues at the observed reset, never below the floor", () => {
  const resetAt = "2026-12-31T13:00:00.000Z";
  const out = run({ rule: PREMIUM_QUEUE, candidates: [SONNET, HAIKU], observedResetAt: (id) => (id === "opus" ? resetAt : null) });
  assert.equal(out.verdict, "queue");
  assert.deepEqual(out.candidates, []);
  assert.equal(out.retry_after, resetAt);
  assert.equal(out.retry_after_source, "observed_reset");
});

test("heimdall#136: a queue with no observed reset asks again after the poll interval; the level gate's reset counts too", () => {
  const polled = run({ rule: PREMIUM_QUEUE, candidates: [SONNET] });
  assert.equal(polled.retry_after, new Date(NOW.getTime() + QUEUE_POLL_INTERVAL_MS).toISOString());
  assert.equal(polled.retry_after_source, "poll_interval");

  const levels = run({ rule: PREMIUM_QUEUE, candidates: [], levelResetsAt: "2026-12-31T12:30:00.000Z" });
  assert.equal(levels.retry_after, "2026-12-31T12:30:00.000Z");
  assert.equal(levels.retry_after_source, "observed_reset");

  const past = run({ rule: PREMIUM_QUEUE, candidates: [], observedResetAt: () => "2026-12-31T11:00:00.000Z" });
  assert.equal(past.retry_after_source, "poll_interval", "a reset already in the past isn't a retry time");
});

test("heimdall#136: an observed reset of a lane below the queued tier doesn't set retry_after", () => {
  const out = run({ rule: PREMIUM_QUEUE, candidates: [], observedResetAt: (id) => (id === "sonnet" ? "2026-12-31T12:10:00.000Z" : null) });
  assert.equal(out.retry_after_source, "poll_interval");
});

test("heimdall#136: no_route only when the request's own candidate_lanes leave nothing at the floor", () => {
  const narrowed = run({ rule: PREMIUM_QUEUE, candidates: [SONNET], inScope: [SONNET, HAIKU], scopeFromRequest: true });
  assert.equal(narrowed.verdict, "no_route");
  assert.equal(narrowed.retry_after, null);

  const registered = run({ rule: PREMIUM_QUEUE, candidates: [SONNET], inScope: [SONNET, HAIKU] });
  assert.equal(registered.verdict, "queue", "without candidate_lanes a premium-floor class queues even with no premium lane registered");
});

test("heimdall#136: a class whose floor allows it downgrades with a reason, never below the floor", () => {
  const out = run({ rule: STANDARD_DOWNGRADE, candidates: [SONNET, HAIKU] });
  assert.equal(out.verdict, "downgrade");
  assert.deepEqual(out.candidates, ["sonnet"], "economy is below the standard floor");
  assert.equal(out.tier_target, "standard");
  assert.match(out.downgrade_reason ?? "", /no premium lane usable; downgraded to standard by the research downgrade rule \(floor standard\)/);

  const onlyEconomy = run({ rule: STANDARD_DOWNGRADE, candidates: [HAIKU] });
  assert.equal(onlyEconomy.verdict, "queue", "the only lane left is below the floor");
});

test("heimdall#136: downgrade_after queues until max_wait, then downgrades", () => {
  const early = run({ rule: P1_DOWNGRADE_AFTER, candidates: [SONNET], queuedSince: new Date(NOW.getTime() - 10 * 60_000).toISOString() });
  assert.equal(early.verdict, "queue");
  assert.equal(early.retry_after, new Date(NOW.getTime() + 20 * 60_000).toISOString());
  assert.equal(early.retry_after_source, "max_wait");

  const noQueuedSince = run({ rule: P1_DOWNGRADE_AFTER, candidates: [SONNET] });
  assert.equal(noQueuedSince.verdict, "queue", "a first ask has waited 0s");

  const late = run({ rule: P1_DOWNGRADE_AFTER, candidates: [SONNET], queuedSince: new Date(NOW.getTime() - 31 * 60_000).toISOString() });
  assert.equal(late.verdict, "downgrade");
  assert.deepEqual(late.candidates, ["sonnet"]);
  assert.match(late.downgrade_reason ?? "", /after waiting 31m \(max_wait 30m\)/);
});

test("heimdall#136: a free-form class picks the cheapest healthy tier at or above the floor", () => {
  assert.deepEqual(run({ rule: FREE_FORM, candidates: [OPUS, SONNET, HAIKU] }).candidates, ["haiku"]);
  const noEconomy = run({ rule: FREE_FORM, candidates: [OPUS, SONNET] });
  assert.equal(noEconomy.verdict, "route");
  assert.deepEqual(noEconomy.candidates, ["sonnet"]);
  assert.equal(noEconomy.tier_target, "standard");
});

test("heimdall#136: free-form work uses premium only while observed usage leaves the reserve", () => {
  const roomy = run({ rule: FREE_FORM, candidates: [OPUS], observedUsedPercent: () => 50 });
  assert.deepEqual(roomy.candidates, ["opus"]);
  const reserved = run({ rule: FREE_FORM, candidates: [OPUS], observedUsedPercent: () => 80 });
  assert.equal(reserved.verdict, "queue", "used 80% leaves less than the 25% reserve");
  const unobserved = run({ rule: FREE_FORM, candidates: [OPUS], observedUsedPercent: () => null });
  assert.deepEqual(unobserved.candidates, ["opus"], "headroom is never estimated: no observation, no block");
  const forbidden = run({ rule: FREE_FORM, candidates: [OPUS], premiumReserve: { headroom_fraction: 0.25, free_form_may_use_premium: false } });
  assert.equal(forbidden.verdict, "queue");
});

test("heimdall#136: raiseFloor lets the stricter of the class floor and the levels floor win", () => {
  assert.equal(raiseFloor(STANDARD_DOWNGRADE, null), STANDARD_DOWNGRADE);
  assert.equal(raiseFloor(STANDARD_DOWNGRADE, "economy"), STANDARD_DOWNGRADE, "a looser levels floor changes nothing");

  const premium = raiseFloor(STANDARD_DOWNGRADE, "premium");
  assert.equal(premium.tier_floor, "premium");
  assert.equal(premium.on_unavailable, "queue", "a downgrade below the raised floor becomes a queue");
  assert.equal(premium.downgrade_to, null);

  const free = raiseFloor(FREE_FORM, "standard");
  assert.equal(free.tier_floor, "standard");
  assert.equal(free.tier_prefer, "standard");
  assert.equal(free.free_form, true);
  assert.equal(raiseFloor(FREE_FORM, "premium").free_form, false);
});
