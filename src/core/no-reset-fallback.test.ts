// PANT-2109 (PANT-828 Q11): a limit error with no parseable reset benches the
// lane for 1 h, escalating 2 h, 4 h ... up to 24 h on consecutive hits; a
// success clears the ladder; a parsed reset always wins over the fallback.
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClaudeCapSignal } from "./error-parser.js";
import {
  clearNoResetFallback,
  getNoResetFallbackState,
  isNoResetFallbackWindow,
  noResetFallbackWindowMs,
  resolveNoResetFallback,
} from "./no-reset-fallback.js";
import { LanePipeline, type ProviderAdapters } from "./lane-pipeline.js";
import { RotationController } from "./rotation-controller.js";
import { StateStore } from "./state-store.js";
import { routeOutcomeToPassiveResponse } from "./signal-sources/route-outcome.js";
import type { ResponseLike } from "./signal-sources/passive.js";
import type { Lane } from "./lane-registry.js";
import type { LaneStatusValue } from "./status-model.js";
import {
  BACKOFF_NO_RESET_BASE_MS_SETTING_KEY,
  BACKOFF_NO_RESET_CAP_MS_SETTING_KEY,
  DEFAULT_NO_RESET_BASE_MS,
  DEFAULT_NO_RESET_CAP_MS,
  getBackoffNoResetBaseMs,
  getBackoffNoResetCapMs,
} from "./scheduler/backoff-policies/registry.js";

const H = 60 * 60 * 1000;
const T0 = new Date("2026-12-08T12:00:00.000Z");
const at = (ms: number) => new Date(T0.getTime() + ms);
const iso = (ms: number) => at(ms).toISOString();

// --- window ladder ---------------------------------------------------------

const ladder: Array<{ name: string; level: number; base: number; cap: number; expected: number }> = [
  { name: "first hit is the base (1 h)", level: 1, base: H, cap: 24 * H, expected: H },
  { name: "second hit doubles (2 h)", level: 2, base: H, cap: 24 * H, expected: 2 * H },
  { name: "third hit (4 h)", level: 3, base: H, cap: 24 * H, expected: 4 * H },
  { name: "fourth hit (8 h)", level: 4, base: H, cap: 24 * H, expected: 8 * H },
  { name: "fifth hit (16 h)", level: 5, base: H, cap: 24 * H, expected: 16 * H },
  { name: "sixth hit reaches the cap (24 h, not 32 h)", level: 6, base: H, cap: 24 * H, expected: 24 * H },
  { name: "a long streak stays at the cap", level: 500, base: H, cap: 24 * H, expected: 24 * H },
  { name: "custom base 30 min", level: 2, base: H / 2, cap: 24 * H, expected: H },
  { name: "custom cap 3 h", level: 3, base: H, cap: 3 * H, expected: 3 * H },
  { name: "a cap below the base never shortens the base", level: 1, base: 2 * H, cap: H, expected: 2 * H },
];

for (const c of ladder) {
  test(`no-reset fallback ladder: ${c.name}`, () => {
    assert.equal(noResetFallbackWindowMs(c.level, c.base, c.cap), c.expected);
  });
}

// --- parser ----------------------------------------------------------------

const parserCases: Array<{ name: string; input: unknown; reset_at: string; known: boolean; fallback: boolean }> = [
  {
    name: "429 with no reset information gives 1 h, marked as fallback",
    input: { status: 429, body: { error: { message: "rate limited" } } },
    reset_at: iso(H),
    known: false,
    fallback: true,
  },
  {
    name: "weekly limit with no reset gives 1 h, not 7 days",
    input: new Error("You've hit your weekly limit"),
    reset_at: iso(H),
    known: false,
    fallback: true,
  },
  {
    name: "a retry-after header wins over the fallback",
    input: { status: 429, headers: { get: (n: string) => (n === "retry-after" ? "120" : null) }, body: {} },
    reset_at: iso(120_000),
    known: true,
    fallback: false,
  },
  {
    name: "an explicit body reset_at wins over the fallback",
    input: { status: 429, body: { error: { message: "weekly limit reached", reset_at: iso(3 * 24 * H) } } },
    reset_at: iso(3 * 24 * H),
    known: true,
    fallback: false,
  },
  {
    name: "Claude CLI reset text wins over the fallback (7pm Chicago = 01:00Z next day)",
    input: new Error("You've hit your weekly limit · resets 7pm (America/Chicago)"),
    reset_at: "2026-12-09T01:00:00.000Z",
    known: true,
    fallback: false,
  },
  {
    name: "a session limit with no reset keeps its known 5 h window and does not escalate",
    input: new Error("You've hit your session limit"),
    reset_at: iso(5 * H),
    known: false,
    fallback: false,
  },
];

for (const c of parserCases) {
  test(`no-reset fallback parser: ${c.name}`, () => {
    const signal = parseClaudeCapSignal(c.input, T0);
    assert.ok(signal);
    assert.equal(signal.reset_at, c.reset_at);
    assert.equal(signal.reset_at_known, c.known);
    assert.equal(signal.reset_at_fallback, c.fallback);
  });
}

// --- settings --------------------------------------------------------------

test("no-reset fallback settings: defaults are 1 h base and 24 h cap", () => {
  const store = new StateStore(":memory:");
  assert.equal(getBackoffNoResetBaseMs(store), DEFAULT_NO_RESET_BASE_MS);
  assert.equal(getBackoffNoResetCapMs(store), DEFAULT_NO_RESET_CAP_MS);
  assert.equal(DEFAULT_NO_RESET_BASE_MS, H);
  assert.equal(DEFAULT_NO_RESET_CAP_MS, 24 * H);
  store.close();
});

test("no-reset fallback settings: configured base and cap drive the ladder", () => {
  const store = new StateStore(":memory:");
  store.setSetting(BACKOFF_NO_RESET_BASE_MS_SETTING_KEY, String(10 * 60 * 1000));
  store.setSetting(BACKOFF_NO_RESET_CAP_MS_SETTING_KEY, String(30 * 60 * 1000));
  const windows: number[] = [];
  let now = 0;
  for (let i = 0; i < 4; i++) {
    const until = Date.parse(resolveNoResetFallback(store, "lane", at(now)));
    windows.push(until - at(now).getTime());
    now = until - T0.getTime(); // the window ran out; the next hit escalates
  }
  assert.deepEqual(windows, [10, 20, 30, 30].map((m) => m * 60 * 1000));
  store.close();
});

test("no-reset fallback settings: garbage or non-positive values read as the defaults", () => {
  const store = new StateStore(":memory:");
  store.setSetting(BACKOFF_NO_RESET_BASE_MS_SETTING_KEY, "-5");
  store.setSetting(BACKOFF_NO_RESET_CAP_MS_SETTING_KEY, "soon");
  assert.equal(getBackoffNoResetBaseMs(store), H);
  assert.equal(getBackoffNoResetCapMs(store), 24 * H);
  store.close();
});

// --- per-lane state --------------------------------------------------------

test("no-reset fallback state: a hit inside an active window reuses it, no escalation", () => {
  const store = new StateStore(":memory:");
  const first = resolveNoResetFallback(store, "lane", at(0));
  assert.equal(first, iso(H));
  assert.equal(resolveNoResetFallback(store, "lane", at(30 * 60 * 1000)), first);
  assert.equal(getNoResetFallbackState(store, "lane").level, 1);
  store.close();
});

test("no-reset fallback state: success clears the ladder, the next hit starts at the base again", () => {
  const store = new StateStore(":memory:");
  resolveNoResetFallback(store, "lane", at(0));
  resolveNoResetFallback(store, "lane", at(H)); // 2 h window
  assert.equal(getNoResetFallbackState(store, "lane").level, 2);
  clearNoResetFallback(store, "lane");
  assert.deepEqual(getNoResetFallbackState(store, "lane"), { level: 0, until: null });
  assert.equal(resolveNoResetFallback(store, "lane", at(4 * H)), iso(5 * H));
  store.close();
});

test("no-reset fallback state: lanes escalate independently", () => {
  const store = new StateStore(":memory:");
  resolveNoResetFallback(store, "a", at(0));
  resolveNoResetFallback(store, "a", at(H));
  assert.equal(resolveNoResetFallback(store, "b", at(H)), iso(2 * H));
  assert.equal(getNoResetFallbackState(store, "a").level, 2);
  assert.equal(getNoResetFallbackState(store, "b").level, 1);
  store.close();
});

test("no-reset fallback state: isNoResetFallbackWindow only matches the lane's own fallback", () => {
  const store = new StateStore(":memory:");
  const until = resolveNoResetFallback(store, "lane", at(0));
  assert.equal(isNoResetFallbackWindow(store, "lane", until), true);
  assert.equal(isNoResetFallbackWindow(store, "lane", iso(2 * H)), false);
  assert.equal(isNoResetFallbackWindow(store, "lane", null), false);
  assert.equal(isNoResetFallbackWindow(store, "other", until), false);
  store.close();
});

// --- LanePipeline ----------------------------------------------------------

const LANE: Lane = { lane_id: "claude@test", provider: "claude", credential_ref: "T", credential: "sk-ant-fake" };

type ProbeStep = { status: LaneStatusValue; reset_at: string | null; reset_at_fallback?: boolean };

function pipelineHarness() {
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: LANE.lane_id, provider: LANE.provider, credential_ref: LANE.credential_ref });
  let nowMs = 0;
  let next: ProbeStep = { status: "up", reset_at: null };
  const adapters: ProviderAdapters = {
    checkPublicStatus: async () => ({ status: "operational", reason: null }),
    probe: async () => ({ ...next, reason: "limit", error_code: next.status === "up" ? null : "rate_limit" }),
  };
  const pipeline = new LanePipeline(store, { now: () => iso(nowMs), lastPassiveResponse: () => null }, adapters);
  return {
    store,
    async probe(atMs: number, step: ProbeStep) {
      nowMs = atMs;
      next = step;
      await pipeline.refresh(LANE);
      return store.getCurrentStatus(LANE.lane_id);
    },
  };
}

const NO_RESET: ProbeStep = { status: "out_of_credit", reset_at: iso(H), reset_at_fallback: true };

test("LanePipeline: repeated no-reset probes escalate 1 h, 2 h, 4 h ... capped at 24 h; each window ends in a re-probe", async () => {
  const h = pipelineHarness();
  const windows: number[] = [];
  let now = 0;
  for (let i = 0; i < 7; i++) {
    // Each probe happens when the previous window ran out: the scheduler's re-probe.
    const status = await h.probe(now, { ...NO_RESET, reset_at: iso(now + H) });
    assert.notEqual(status?.status, "up", "a window never flips the lane to up by itself");
    const until = Date.parse(status!.reset_at!) - T0.getTime();
    windows.push((until - now) / H);
    now = until;
  }
  assert.deepEqual(windows, [1, 2, 4, 8, 16, 24, 24]);
  h.store.close();
});

test("LanePipeline: a successful probe resets the escalation", async () => {
  const h = pipelineHarness();
  await h.probe(0, NO_RESET);
  await h.probe(H, { ...NO_RESET, reset_at: iso(2 * H) }); // 2 h window, ends at 3 h
  assert.equal(getNoResetFallbackState(h.store, LANE.lane_id).level, 2);
  await h.probe(3 * H, { status: "up", reset_at: null });
  assert.equal(getNoResetFallbackState(h.store, LANE.lane_id).level, 0);
  const status = await h.probe(4 * H, { ...NO_RESET, reset_at: iso(5 * H) });
  assert.equal(status?.reset_at, iso(5 * H), "back to the 1 h base");
  h.store.close();
});

test("LanePipeline: a parsed reset time wins over the fallback and leaves the ladder alone", async () => {
  const h = pipelineHarness();
  await h.probe(0, NO_RESET);
  const parsed = iso(3 * 24 * H);
  const status = await h.probe(H, { status: "out_of_credit", reset_at: parsed, reset_at_fallback: false });
  assert.equal(status?.reset_at, parsed);
  assert.equal(getNoResetFallbackState(h.store, LANE.lane_id).level, 1);
  h.store.close();
});

test("LanePipeline: a route-outcome failure with no reset gets the fallback window; a success outcome clears it", async () => {
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: LANE.lane_id, provider: LANE.provider, credential_ref: LANE.credential_ref });
  let nowMs = 0;
  let pending: ResponseLike | null = null;
  const adapters: ProviderAdapters = {
    checkPublicStatus: async () => ({ status: "operational", reason: null }),
    probe: async () => ({ status: "up", reset_at: null, reason: null }),
  };
  const pipeline = new LanePipeline(
    store,
    {
      now: () => iso(nowMs),
      lastPassiveResponse: () => {
        const p = pending;
        pending = null;
        return p;
      },
    },
    adapters,
  );

  pending = routeOutcomeToPassiveResponse(
    { outcome: "failure", metadata: { error: { status: 429, body: { error: { message: "rate limited" } } } } },
    at(0),
  );
  await pipeline.refresh(LANE);
  assert.equal(store.getCurrentStatus(LANE.lane_id)?.reset_at, iso(H));
  assert.equal(getNoResetFallbackState(store, LANE.lane_id).level, 1);

  nowMs = H;
  pending = routeOutcomeToPassiveResponse({ outcome: "success", metadata: null }, at(H));
  await pipeline.refresh(LANE);
  assert.equal(getNoResetFallbackState(store, LANE.lane_id).level, 0);
  store.close();
});

// --- RotationController ----------------------------------------------------

function rotationHarness(now: { ms: number }) {
  const store = new StateStore(":memory:");
  const lanes: Lane[] = [
    { lane_id: "claude-a", provider: "claude", credential_ref: "A", credential: "sk-a" },
    { lane_id: "claude-b", provider: "claude", credential_ref: "B", credential: "sk-b" },
  ];
  for (const lane of lanes) {
    store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
    store.recordStatus({ lane_id: lane.lane_id, status: "up", reset_at: null, reason: null, signal_source: "passive", observed_at: iso(0) });
  }
  const registry = { list: () => lanes, get: (id: string) => lanes.find((l) => l.lane_id === id) };
  const controller = new RotationController(registry as never, store, { now: () => at(now.ms) });
  return { store, controller };
}

test("RotationController: a no-reset cap uses the escalating window, and the window's end is not an automatic flip to up", () => {
  const now = { ms: 0 };
  const { store, controller } = rotationHarness(now);
  controller.markCapped("claude-a", parseClaudeCapSignal({ status: 429, body: { error: { message: "weekly limit reached" } } }, at(0))!);
  assert.equal(store.getCurrentStatus("claude-a")?.reset_at, iso(H));

  now.ms = 2 * H;
  assert.deepEqual(controller.restoreExpiredCaps(), [], "fallback window waits for a re-probe");
  assert.equal(store.getCurrentStatus("claude-a")?.status, "out_of_credit");

  controller.markCapped("claude-a", parseClaudeCapSignal({ status: 429, body: { error: { message: "weekly limit reached" } } }, at(2 * H))!);
  assert.equal(store.getCurrentStatus("claude-a")?.reset_at, iso(4 * H), "second hit escalates to 2 h");
  store.close();
});

test("RotationController: a parsed reset still restores automatically once it passes", () => {
  const now = { ms: 0 };
  const { store, controller } = rotationHarness(now);
  controller.markCapped("claude-a", parseClaudeCapSignal({ status: 429, body: { error: { message: "weekly limit reached", reset_at: iso(H) } } }, at(0))!);
  now.ms = 2 * H;
  assert.deepEqual(controller.restoreExpiredCaps(), ["claude-a"]);
  store.close();
});

test("RotationController: a request that goes through clears the lane's escalation", async () => {
  const now = { ms: 0 };
  const { store, controller } = rotationHarness(now);
  resolveNoResetFallback(store, "claude-a", at(0));
  now.ms = 2 * H;
  controller.setActiveAccount("claude-a");
  await controller.request(async () => ({ status: 200, body: {} }));
  assert.equal(getNoResetFallbackState(store, "claude-a").level, 0);
  store.close();
});
