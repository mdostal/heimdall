import { test } from "node:test";
import assert from "node:assert/strict";
import { InProcessScheduler } from "./in-process-scheduler.js";
import { BILLING_ERROR_BACKOFF_MS } from "./in-process-scheduler.js";
import { StateStore } from "../state-store.js";
import type { Lane } from "../lane-registry.js";
import type { ArgusEmitter } from "../telemetry/argus-client.js";
import type { LanePipeline } from "../lane-pipeline.js";
import {
  BACKOFF_POLICY_SETTING_KEY,
  BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY,
  BACKOFF_EXPONENTIAL_MULTIPLIER_SETTING_KEY,
  BACKOFF_EXPONENTIAL_CEILING_MS_SETTING_KEY,
  backoffPolicyOverrideSettingKey,
} from "./backoff-policies/registry.js";

const LANE: Lane = {
  lane_id: "claude@mathew.dostal",
  provider: "claude",
  credential_ref: "CLAUDE_TOKEN",
  credential: "fake",
};

function fakeArgus(): ArgusEmitter & { ticks: unknown[]; flips: unknown[] } {
  const ticks: unknown[] = [];
  const flips: unknown[] = [];
  return {
    ticks,
    flips,
    emitTick: (params) => ticks.push(params),
    emitStatusFlip: (params) => flips.push(params),
    emitActuationResult: () => {},
  };
}

function fakePipeline(refresh: (lane: Lane) => Promise<void>): LanePipeline {
  return { refresh } as unknown as LanePipeline;
}

function seedStore(
  status: "up" | "down" | "degraded" | "out_of_credit",
  reset_at: string | null = null,
  error_code: "rate_limit" | "quota_exceeded" | "billing_error" | "auth_failed" | "server_error" | "network_error" | "unknown" | null = null,
): StateStore {
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: LANE.lane_id, provider: LANE.provider, credential_ref: LANE.credential_ref });
  store.recordStatus({
    lane_id: LANE.lane_id,
    status,
    reset_at,
    reason: null,
    error_code,
    signal_source: "active_probe",
    observed_at: "2026-07-25T12:00:00.000Z",
  });
  return store;
}

test("engages (calls refresh) when the lane is suspect", async () => {
  const store = seedStore("degraded");
  let refreshCalled = false;
  const pipeline = fakePipeline(async () => {
    refreshCalled = true;
  });
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus: fakeArgus() });

  await scheduler.poll();

  assert.equal(refreshCalled, true);
  store.close();
});

test("does NOT engage (does not call refresh) when the lane is healthy and was probed recently", async () => {
  const store = seedStore("up"); // observed_at: "2026-07-25T12:00:00.000Z"
  let refreshCalled = false;
  const pipeline = fakePipeline(async () => {
    refreshCalled = true;
  });
  // nowImpl is at the same instant as the seed — 0 ms elapsed, well under
  // HEALTHY_PROBE_INTERVAL_MS (5 min), so no re-probe should fire.
  const scheduler = new InProcessScheduler({
    lane: LANE, pipeline, store, argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
  });

  await scheduler.poll();

  assert.equal(refreshCalled, false);
  store.close();
});

test("re-probes a healthy lane after HEALTHY_PROBE_INTERVAL_MS has elapsed since last_updated", async () => {
  const store = seedStore("up"); // observed_at: "2026-07-25T12:00:00.000Z"
  let refreshCalled = false;
  const pipeline = fakePipeline(async () => {
    refreshCalled = true;
  });
  // 10 minutes later — exceeds the 5-minute healthy probe interval.
  const scheduler = new InProcessScheduler({
    lane: LANE, pipeline, store, argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:10:00.000Z",
  });

  await scheduler.poll();

  assert.equal(refreshCalled, true, "healthy lane should be re-probed once its probe interval has elapsed");
  store.close();
});

test("engages for down and out_of_credit too, not just degraded", async () => {
  for (const status of ["down", "out_of_credit"] as const) {
    const store = seedStore(status);
    let refreshCalled = false;
    const pipeline = fakePipeline(async () => {
      refreshCalled = true;
    });
    const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus: fakeArgus() });
    await scheduler.poll();
    assert.equal(refreshCalled, true, `expected engagement for status=${status}`);
    store.close();
  }
});

test("overlap guard: a second poll while a refresh is in-flight does not call refresh again", async () => {
  const store = seedStore("degraded");
  let refreshCallCount = 0;
  let resolveFirst: () => void = () => {};
  const pipeline = fakePipeline(async () => {
    refreshCallCount += 1;
    await new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
  });
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus: fakeArgus() });

  const firstPoll = scheduler.poll(); // starts, refresh in-flight, awaiting resolveFirst
  await Promise.resolve(); // let the first poll reach the in-flight await
  const secondPoll = scheduler.poll(); // should skip — refresh already in-flight

  resolveFirst();
  await firstPoll;
  await secondPoll;

  assert.equal(refreshCallCount, 1);
  store.close();
});

test("a throwing refresh() is caught, isolated, and does not prevent future scheduling", async () => {
  const store = seedStore("down");
  const errors: unknown[] = [];
  const pipeline = fakePipeline(async () => {
    throw new Error("provider unreachable");
  });
  let scheduleCount = 0;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline,
    store,
    argus: fakeArgus(),
    onError: (err) => errors.push(err),
    setTimeoutImpl: ((fn: () => void, _ms: number) => {
      scheduleCount += 1;
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // schedules first timer (does not run poll yet)
  await scheduler.poll(); // manually drive one poll cycle, simulating the timer firing

  assert.equal(errors.length, 1);
  assert.match((errors[0] as Error).message, /provider unreachable/);
  assert.ok(scheduleCount >= 2, "expected scheduling to continue after the error (start() + poll()'s own reschedule)");
  store.close();
});

test("emits a tick to Argus when it engages", async () => {
  const store = seedStore("degraded");
  const argus = fakeArgus();
  const pipeline = fakePipeline(async () => {});
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus });

  await scheduler.poll();

  assert.equal(argus.ticks.length, 1);
  assert.deepEqual(argus.ticks[0], {
    laneId: LANE.lane_id,
    provider: LANE.provider,
    source: "in_process_scheduler",
  });
  store.close();
});

test("emits a status-flip to Argus when refresh() changes the lane's status", async () => {
  const store = seedStore("down");
  const argus = fakeArgus();
  const pipeline = fakePipeline(async (lane) => {
    store.recordStatus({
      lane_id: lane.lane_id,
      status: "up",
      reset_at: null,
      reason: null,
      signal_source: "active_probe",
      observed_at: "2026-07-25T12:00:05.000Z",
    });
  });
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus });

  await scheduler.poll();

  assert.equal(argus.flips.length, 1);
  assert.deepEqual(argus.flips[0], {
    laneId: LANE.lane_id,
    provider: LANE.provider,
    from: "down",
    to: "up",
  });
  store.close();
});

test("does not emit a status-flip when status is unchanged after refresh", async () => {
  const store = seedStore("degraded");
  const argus = fakeArgus();
  const pipeline = fakePipeline(async (lane) => {
    store.recordStatus({
      lane_id: lane.lane_id,
      status: "degraded",
      reset_at: null,
      reason: "still degraded",
      signal_source: "active_probe",
      observed_at: "2026-07-25T12:00:05.000Z",
    });
  });
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus });

  await scheduler.poll();

  assert.equal(argus.flips.length, 0);
  store.close();
});

test("stop() prevents further polling from being scheduled", async () => {
  const store = seedStore("up");
  let scheduleCount = 0;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void) => {
      scheduleCount += 1;
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  assert.equal(scheduleCount, 1);
  scheduler.stop();
  await scheduler.poll(); // even if driven manually, poll() itself checks `stopped`
  assert.equal(scheduleCount, 1, "no further scheduling after stop()");
  store.close();
});

test("stop() cancels the real underlying timer even after a manual poll() rescheduled it (no leaked timer)", async () => {
  // Regression test: start() schedules a real timer; a manually-invoked
  // poll() (as other tests do for determinism) used to overwrite `this.timer`
  // WITHOUT cancelling the original underlying timer, leaking it to fire
  // later regardless of a subsequent stop() call.
  const store = seedStore("up");
  const clearedTimers: unknown[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void) => Symbol("timer")) as unknown as typeof setTimeout,
    clearTimeoutImpl: ((handle: unknown) => {
      clearedTimers.push(handle);
    }) as typeof clearTimeout,
  });

  scheduler.start(); // schedules timer A
  await scheduler.poll(); // manually driven — must cancel timer A before scheduling timer B
  scheduler.stop(); // must cancel timer B

  assert.equal(clearedTimers.length, 2, "both the original and the rescheduled timer must be cleared");
  store.close();
});

test("reset_at-aware delay: schedules the next poll at reset_at, not the flat interval, when reset_at is known and in the future", async () => {
  // Lane stays suspect after refresh (pipeline doesn't change status) with a
  // reset_at 30 minutes past "now" (nowImpl below) — the next scheduled
  // delay should reflect that ~30min wait, not the 5s default.
  const store = seedStore("out_of_credit", "2026-07-25T12:30:00.000Z");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // schedules delays[0] with the default interval (unrelated to this test)
  await scheduler.poll(); // manually driven — schedules delays[1], the one under test

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 30 * 60 * 1000, "expected the delay to equal reset_at - now (30 minutes)");
  store.close();
});

test("reset_at-aware delay: falls back to the flat interval when reset_at is null (unknown-reason down)", async () => {
  const store = seedStore("down", null);
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 5_000, "expected the existing flat DEFAULT_INTERVAL_MS when reset_at is unknown");
  store.close();
});

test("reset_at-aware delay: clamps to the flat interval floor when reset_at is in the past (clock skew / stale data)", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T11:00:00.000Z"); // 1h in the past relative to nowImpl below
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 5_000, "a past reset_at must clamp to the flat interval floor, never negative/zero");
  store.close();
});

test("reset_at-aware delay: a lane that recovers to healthy reverts to the flat interval regardless of the prior reset_at", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T18:00:00.000Z"); // far future — would dominate if not for recovery
  const pipeline = fakePipeline(async (lane) => {
    store.recordStatus({
      lane_id: lane.lane_id,
      status: "up",
      reset_at: null,
      reason: null,
      signal_source: "active_probe",
      observed_at: "2026-07-25T12:00:05.000Z",
    });
  });
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline,
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 5_000, "a recovered (healthy) lane always gets the flat interval, unaffected by the pre-recovery reset_at");
  store.close();
});

test("hdl-error-taxonomy: an auth_failed lane backs off to the fixed long interval, not the flat 5s or a (nonexistent) reset_at", async () => {
  const store = seedStore("down", null, "auth_failed");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 5 * 60_000, "expected the fixed 5-minute auth_failed backoff, not the flat 5s interval");
  store.close();
});

test("hdl-error-taxonomy: a suspect lane with any OTHER error_code is unaffected — still gets the flat interval when reset_at is unknown", async () => {
  const store = seedStore("degraded", null, "rate_limit");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 5_000, "rate_limit (and every other non-auth_failed code) must not trigger the backoff — the SLA-driven fine cadence still applies");
  store.close();
});

test("hdl-error-taxonomy: an operator's manual_reset_at wins outright over the auth_failed backoff", async () => {
  const store = seedStore("down", null, "auth_failed");
  store.setManualResetAt(LANE.lane_id, "2026-07-25T12:10:00.000Z"); // operator: "I'll fix this in 10 minutes"
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 10 * 60_000, "the operator's explicit manual_reset_at (10 minutes) must win over the automatic 5-minute auth_failed backoff");
  store.close();
});

test("hdl-lm-03: manual_reset_at wins over the sensed reset_at when set", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T12:05:00.000Z"); // sensed reset_at: 5 min out
  store.setManualResetAt(LANE.lane_id, "2026-07-25T13:00:00.000Z"); // manual: 1 hour out
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 60 * 60 * 1000, "expected the manual_reset_at (1 hour) to win over the sensed reset_at (5 minutes)");
  store.close();
});

test("hdl-lm-03: byte-identical to pre-hdl-lm-03 behavior when manual_reset_at is unset (null)", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T12:30:00.000Z");
  // no setManualResetAt call — stays null
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 30 * 60 * 1000, "expected the sensed reset_at (30 minutes) to decide, unchanged from hdl-rar-01 behavior");
  store.close();
});

test("hdl-lm-03: clearing manual_reset_at (set back to null) reverts to the sensed reset_at", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T12:10:00.000Z"); // sensed: 10 min out
  store.setManualResetAt(LANE.lane_id, "2026-07-25T18:00:00.000Z"); // manual: far out
  store.setManualResetAt(LANE.lane_id, null); // cleared
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    nowImpl: () => "2026-07-25T12:00:00.000Z",
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start();
  await scheduler.poll();

  assert.equal(delays.length, 2);
  assert.equal(delays[1], 10 * 60 * 1000, "expected the sensed reset_at (10 minutes) to decide once the manual override was cleared");
  store.close();
});

test("hdl-bp-03: consecutiveSuspectTicks increments while suspect, resets to exactly 0 the instant the lane recovers, and restarts at 1 on the next suspect tick", async () => {
  // This is the epic's single highest-risk property (docs/scheduler-
  // constraints.md's "backs off immediately on recovery" guarantee):
  // simulates suspect -> suspect -> healthy -> suspect again, asserting the
  // counter at every step, not just inferring it indirectly through delays.
  const store = seedStore("degraded"); // no reset_at, no error_code
  const pipeline = fakePipeline(async () => {}); // no-op: does not itself change status
  const scheduler = new InProcessScheduler({ lane: LANE, pipeline, store, argus: fakeArgus() });

  await scheduler.poll(); // 1st consecutive suspect tick
  assert.equal(scheduler.consecutiveSuspectTicks, 1, "first suspect tick must be 1 (1-indexed), not 0");

  await scheduler.poll(); // 2nd consecutive suspect tick
  assert.equal(scheduler.consecutiveSuspectTicks, 2, "second consecutive suspect tick must be 2");

  // Simulate recovery (as a real refresh() would do by writing a new status).
  store.recordStatus({
    lane_id: LANE.lane_id,
    status: "up",
    reset_at: null,
    reason: null,
    error_code: null,
    signal_source: "active_probe",
    observed_at: "2026-07-25T12:00:10.000Z",
  });
  await scheduler.poll();
  assert.equal(
    scheduler.consecutiveSuspectTicks,
    0,
    "consecutiveSuspectTicks must reset to exactly 0 the instant the lane is no longer suspect, not decrement or hold",
  );

  // Simulate a fresh degradation after the healthy interlude.
  store.recordStatus({
    lane_id: LANE.lane_id,
    status: "degraded",
    reset_at: null,
    reason: null,
    error_code: null,
    signal_source: "active_probe",
    observed_at: "2026-07-25T12:00:15.000Z",
  });
  await scheduler.poll();
  assert.equal(scheduler.consecutiveSuspectTicks, 1, "the next suspect tick after recovery must restart at 1, not continue from the pre-recovery count");

  store.close();
});

// hdl-bp-04: this is the core proof the story exists to deliver — the
// scheduler reads the resolved policy + parameters from the settings table
// on every tick, instead of hdl-bp-03's hardcoded ACTIVE_BACKOFF_POLICY
// constant, and reflects a live settings change without a process restart
// (no scheduler recreation between writes below).

test("hdl-bp-04: a non-default policy + parameters written directly to the settings table are used on the scheduler's next tick", async () => {
  const store = seedStore("degraded"); // LANE.provider === 'claude', no reset_at, no error_code
  store.setSetting(BACKOFF_POLICY_SETTING_KEY, "progressive");
  store.setSetting(BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY, "3");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // delays[0]: default interval, unrelated to this test
  await scheduler.poll(); // 1st suspect tick: progressive(1, cap 3) = 5000 * min(1,3)
  await scheduler.poll(); // 2nd suspect tick: 5000 * min(2,3)
  await scheduler.poll(); // 3rd suspect tick: 5000 * min(3,3)
  await scheduler.poll(); // 4th suspect tick: 5000 * min(4,3) — cap reached, holds

  assert.deepEqual(
    delays.slice(1),
    [5_000, 10_000, 15_000, 15_000],
    "expected progressive's baseIntervalMs * min(consecutiveSuspectTicks, levelCap) using the settings-stored levelCap=3, not static's flat 5000 every tick",
  );
  store.close();
});

test("hdl-bp-04: a live settings change takes effect on the very next tick — no scheduler restart required", async () => {
  const store = seedStore("degraded"); // settings unset -> defaults to 'static'
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // delays[0]: default interval, unrelated to this test
  await scheduler.poll(); // 1st suspect tick, static default: flat 5000
  assert.equal(delays.at(-1), 5_000, "unset settings must still behave byte-identically to the hdl-bp-03 'static' default");

  // Operator writes directly to the settings table mid-run — the same
  // scheduler instance, no restart, no recreation.
  store.setSetting(BACKOFF_POLICY_SETTING_KEY, "exponential");
  store.setSetting(BACKOFF_EXPONENTIAL_MULTIPLIER_SETTING_KEY, "2");
  store.setSetting(BACKOFF_EXPONENTIAL_CEILING_MS_SETTING_KEY, "300000");

  await scheduler.poll(); // 2nd suspect tick: exponential(2) = 5000 * 2**(2-1) = 10000
  assert.equal(delays.at(-1), 10_000, "the live settings change must be picked up on the very next tick, without restarting the process/scheduler");

  store.close();
});

test("hdl-bp-04: per-provider override resolution end-to-end — present and valid wins over the global choice", async () => {
  const store = seedStore("degraded"); // LANE.provider === 'claude'
  store.setSetting(BACKOFF_POLICY_SETTING_KEY, "static"); // global stays static
  store.setSetting(backoffPolicyOverrideSettingKey("claude"), "progressive");
  store.setSetting(BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY, "5");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // delays[0]: default interval, unrelated to this test
  await scheduler.poll(); // 1st suspect tick
  await scheduler.poll(); // 2nd suspect tick

  assert.deepEqual(
    delays.slice(-2),
    [5_000, 10_000],
    "claude's provider-specific override (progressive) must be used, not the global 'static' choice",
  );
  store.close();
});

test("hdl-bp-04: per-provider override resolution end-to-end — absent for this lane's provider falls through to the global choice", async () => {
  const store = seedStore("degraded"); // LANE.provider === 'claude'
  store.setSetting(BACKOFF_POLICY_SETTING_KEY, "progressive");
  store.setSetting(BACKOFF_PROGRESSIVE_LEVEL_CAP_SETTING_KEY, "5");
  // An override exists, but for a DIFFERENT provider — must not affect claude's lane.
  store.setSetting(backoffPolicyOverrideSettingKey("ollama"), "static");
  const delays: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {}),
    store,
    argus: fakeArgus(),
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  scheduler.start(); // delays[0]: default interval, unrelated to this test
  await scheduler.poll(); // 1st suspect tick
  await scheduler.poll(); // 2nd suspect tick

  assert.deepEqual(
    delays.slice(-2),
    [5_000, 10_000],
    "claude's lane has no override of its own, so it must fall through to the global 'progressive' choice, unaffected by ollama's override",
  );
  store.close();
});

// --- PANT-2105: event-triggered probes first, timers as the backstop --------

/** A setTimeout that records every scheduled delay but never fires — any refresh seen must come from an event, not a tick. */
function frozenTimers(): { setTimeoutImpl: typeof setTimeout; clearTimeoutImpl: typeof clearTimeout; delays: number[] } {
  const delays: number[] = [];
  return {
    delays,
    setTimeoutImpl: ((_fn: () => void, ms: number) => {
      delays.push(ms);
      return { id: delays.length } as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as unknown as typeof clearTimeout,
  };
}

const EVENT_NOW = "2026-07-25T12:00:01.000Z"; // 1s after seedStore's observed_at

for (const reason of ["route_outcome", "status_push"] as const) {
  test(`PANT-2105: a ${reason} event probes a healthy lane at once, without a timer tick, and leaves the backstop timer alone`, async () => {
    const store = seedStore("up");
    let refreshes = 0;
    const timers = frozenTimers();
    const argus = fakeArgus();
    const scheduler = new InProcessScheduler({
      lane: LANE,
      pipeline: fakePipeline(async () => {
        refreshes += 1;
      }),
      store,
      argus,
      nowImpl: () => EVENT_NOW,
      ...timers,
    });
    scheduler.start();
    assert.deepEqual(timers.delays, [5_000], "start() arms the backstop timer once");

    assert.equal(await scheduler.probeNow(reason), "probed");
    assert.equal(refreshes, 1, "the event refreshed the lane even though it is healthy and freshly probed");
    assert.deepEqual(timers.delays, [5_000], "an event probe never re-arms or shifts the backstop timer");
    assert.equal(scheduler.consecutiveSuspectTicks, 0, "an event probe is not a backoff tick");
    assert.deepEqual(argus.ticks, [{ laneId: LANE.lane_id, provider: LANE.provider, source: `event_trigger:${reason}` }]);
    scheduler.stop();
    store.close();
  });
}

test("PANT-2105: an event probe that changes the status emits a status flip", async () => {
  const store = seedStore("up");
  const argus = fakeArgus();
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      store.recordStatus({ lane_id: LANE.lane_id, status: "out_of_credit", reset_at: null, reason: "quota", error_code: "quota_exceeded", signal_source: "active_probe", observed_at: EVENT_NOW });
    }),
    store,
    argus,
    nowImpl: () => EVENT_NOW,
  });
  await scheduler.probeNow("status_push");
  assert.deepEqual(argus.flips, [{ laneId: LANE.lane_id, provider: LANE.provider, from: "up", to: "out_of_credit" }]);
  store.close();
});

test("PANT-2105: an evidence event landing mid-refresh queues exactly one follow-up probe right after it", async () => {
  const store = seedStore("degraded");
  let refreshes = 0;
  let release!: () => void;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      refreshes += 1;
      if (refreshes === 1) await new Promise<void>((resolve) => (release = resolve));
    }),
    store,
    argus: fakeArgus(),
    nowImpl: () => EVENT_NOW,
  });

  const tick = scheduler.poll(); // timer-driven refresh, held open
  await new Promise((r) => setImmediate(r));
  const first = scheduler.probeNow("route_outcome");
  const second = scheduler.probeNow("status_push");
  assert.strictEqual(first, second, "a second event while one is queued joins the same follow-up");
  assert.equal(refreshes, 1, "no overlapping refresh while one is in flight");

  release();
  await tick;
  assert.equal(await first, "queued");
  assert.equal(refreshes, 2, "the queued follow-up ran once, after the in-flight refresh");
  store.close();
});

test("PANT-2105: a dispatch against a suspect lane probes it at once, then is throttled to one probe per base interval", async () => {
  const store = seedStore("down", null, "rate_limit");
  let refreshes = 0;
  let now = EVENT_NOW;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      refreshes += 1;
    }),
    store,
    argus: fakeArgus(),
    nowImpl: () => now,
    ...frozenTimers(),
  });

  assert.equal(await scheduler.probeNow("dispatch_suspect"), "probed");
  assert.equal(refreshes, 1);
  now = "2026-07-25T12:00:04.000Z"; // 3s later, inside the 5s base interval
  assert.equal(await scheduler.probeNow("dispatch_suspect"), "throttled");
  assert.equal(refreshes, 1);
  now = "2026-07-25T12:00:06.500Z"; // past the base interval
  assert.equal(await scheduler.probeNow("dispatch_suspect"), "probed");
  assert.equal(refreshes, 2);
  store.close();
});

test("PANT-2105: a timer-tick refresh also counts toward the dispatch throttle", async () => {
  const store = seedStore("degraded", null, "server_error");
  let refreshes = 0;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      refreshes += 1;
    }),
    store,
    argus: fakeArgus(),
    nowImpl: () => EVENT_NOW,
    ...frozenTimers(),
  });
  await scheduler.poll();
  assert.equal(await scheduler.probeNow("dispatch_suspect"), "throttled");
  assert.equal(refreshes, 1);
  store.close();
});

test("PANT-2105: dispatch triggers skip a healthy lane, a lane waiting on a known reset time, and an auth_failed lane", async () => {
  const cases: Array<{ name: string; store: StateStore; manualResetAt?: string }> = [
    { name: "healthy", store: seedStore("up") },
    { name: "sensed reset_at in the future", store: seedStore("out_of_credit", "2026-07-25T13:00:00.000Z", "quota_exceeded") },
    { name: "auth_failed backoff", store: seedStore("down", null, "auth_failed") },
    { name: "operator reset_at in the future", store: seedStore("down", null, "rate_limit"), manualResetAt: "2026-07-25T13:00:00.000Z" },
  ];
  for (const c of cases) {
    if (c.manualResetAt) c.store.setManualResetAt(LANE.lane_id, c.manualResetAt);
    let refreshes = 0;
    const scheduler = new InProcessScheduler({
      lane: LANE,
      pipeline: fakePipeline(async () => {
        refreshes += 1;
      }),
      store: c.store,
      argus: fakeArgus(),
      nowImpl: () => EVENT_NOW,
    });
    assert.equal(await scheduler.probeNow("dispatch_suspect"), "skipped", c.name);
    assert.equal(refreshes, 0, c.name);
    c.store.close();
  }
});

test("PANT-2105: a past reset_at no longer defers a dispatch probe", async () => {
  const store = seedStore("out_of_credit", "2026-07-25T11:00:00.000Z", "quota_exceeded");
  let refreshes = 0;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      refreshes += 1;
    }),
    store,
    argus: fakeArgus(),
    nowImpl: () => EVENT_NOW,
  });
  assert.equal(await scheduler.probeNow("dispatch_suspect"), "probed");
  assert.equal(refreshes, 1);
  store.close();
});

test("PANT-2105: a failing event probe is reported through onError and never wedges the scheduler", async () => {
  const store = seedStore("up");
  const errors: unknown[] = [];
  let calls = 0;
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: fakePipeline(async () => {
      calls += 1;
      if (calls === 1) throw new Error("probe exploded");
    }),
    store,
    argus: fakeArgus(),
    nowImpl: () => EVENT_NOW,
    onError: (err) => errors.push(err),
  });
  assert.equal(await scheduler.probeNow("status_push"), "probed");
  assert.equal(errors.length, 1);
  assert.equal(await scheduler.probeNow("status_push"), "probed");
  assert.equal(calls, 2);
  store.close();
});

test("billing_error without reset_at backs off to daily 24h recheck and recovers immediately when probe returns up", async () => {
  const store = seedStore("out_of_credit", null, "billing_error");
  let creditsReturned = false;
  const pipeline = {
    refresh: async () => {
      if (creditsReturned) {
        store.recordStatus({
          lane_id: LANE.lane_id,
          provider: LANE.provider,
          status: "up",
          reset_at: null,
          reason: null,
          error_code: null,
          signal_source: "active_probe",
          observed_at: "2026-12-17T00:00:00.000Z",
        });
      }
    },
  } as unknown as LanePipeline;
  const scheduled: number[] = [];
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline,
    store,
    argus: fakeArgus(),
    intervalMs: 5_000,
    setTimeoutImpl: ((_fn: () => void, ms: number) => {
      scheduled.push(ms);
      return 1 as unknown as ReturnType<typeof setTimeout>;
    }) as unknown as typeof setTimeout,
    clearTimeoutImpl: (() => {}) as unknown as typeof clearTimeout,
    nowImpl: () => "2026-12-16T00:00:00.000Z",
  });
  (scheduler as unknown as { stopped: boolean }).stopped = false;
  await scheduler.poll();
  assert.equal(scheduled.at(-1), BILLING_ERROR_BACKOFF_MS);
  // dispatch_suspect must not spam probes while waiting for the 24h billing recheck
  assert.equal(await scheduler.probeNow("dispatch_suspect"), "skipped");
  // Next day: monthly credits renew -> probe flips lane back to up -> cadence returns to normal interval
  creditsReturned = true;
  await scheduler.poll();
  assert.equal(store.getCurrentStatus(LANE.lane_id)?.status, "up");
  assert.equal(scheduled.at(-1), 5_000);
});
