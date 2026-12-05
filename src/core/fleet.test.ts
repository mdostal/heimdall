// PANT-1948: the worker fleet across machines.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decideLevel, Fleet, getFleetLanes, loadFleetConfig, parseFleetConfig, renderFleetText, type FleetLaneInfo, type FleetSpinPolicy } from "./fleet.js";
import { LaneRegistry } from "./lane-registry.js";
import { StateStore } from "./state-store.js";

const T0 = new Date("2026-12-05T12:00:00.000Z");
const at = (minutes: number) => new Date(T0.getTime() + minutes * 60_000);

// The hive guard's rules from the ticket: start after 5 free minutes; stop
// at memory pressure >= 2 or under 20% free; stop when idle under 35% free,
// flayr CPU over 500% or load over 10.
const HIVE_POLICY = {
  max_level: 8,
  quiet_minutes: 5,
  stop: { free_mem_pct_below: 20, mem_pressure_at_least: 2 },
  busy: { free_mem_pct_below: 35, priority_cpu_pct_above: 500, load1_above: 10 },
};

const FLEET = {
  machines: [
    { machine: "dragon", label: "mdostal@dragon" },
    { machine: "hive", label: "dostal@hive", priority_user: "hive", policy: HIVE_POLICY },
  ],
  workers: [
    { worker_id: "dragon-claude", machine: "dragon", lane_id: "claude@ffevents", runtime: "claude", runtime_id: "rt-dragon-claude", capacity: 6,
      agents: [{ name: "flayr-build", boards: ["FFE"] }, { name: "auriga-review", role: "reviewer", boards: ["PANT"] }] },
    { worker_id: "dragon-codex", machine: "dragon", lane_id: "codex", runtime: "codex", runtime_id: "rt-dragon-codex", capacity: 6,
      agents: [{ name: "auriga-build-codex", boards: ["PANT"] }] },
    { worker_id: "hive-claude", machine: "hive", lane_id: "claude@ffevents", runtime: "claude", runtime_id: "rt-hive-claude", capacity: 4,
      agents: [{ name: "pantheon-build-hive", boards: ["PANT"] }, { name: "flayr-build-hive", boards: ["FFE"] }] },
    { worker_id: "hive-grok", machine: "hive", lane_id: "grok", runtime: "opencode", runtime_id: "rt-hive-opencode", model: "xai/grok-5", capacity: 4,
      agents: [{ name: "pantheon-build-hive-grok", boards: ["PANT"] }] },
  ],
};

function lanes(overrides: Record<string, Partial<FleetLaneInfo>> = {}): FleetLaneInfo[] {
  return [
    { lane_id: "claude@ffevents", provider: "claude", status: "up", effective_enabled: true, reset_at: null, model: "claude-fable-5-2" },
    { lane_id: "codex", provider: "codex", status: "up", effective_enabled: true, reset_at: null, model: "gpt-6-codex" },
    { lane_id: "grok", provider: "xai", status: "up", effective_enabled: true, reset_at: null, model: "grok-5" },
  ].map((lane) => ({ ...lane, ...overrides[lane.lane_id] }));
}

function fleetOf(store: StateStore, raw: unknown = FLEET): Fleet {
  const parsed = parseFleetConfig(raw);
  assert.deepEqual(parsed.errors, []);
  return new Fleet(store, parsed);
}

function withStore(fn: (store: StateStore) => void): void {
  const store = new StateStore(":memory:");
  try {
    fn(store);
  } finally {
    store.close();
  }
}

const QUIET = { free_mem_pct: 60, mem_pressure: 1, flayr_cpu_pct: 40, load1: 2 };

function policy(): FleetSpinPolicy {
  return parseFleetConfig(FLEET).config.machines[1].policy!;
}

test("decideLevel waits out the quiet minutes, then raises to the policy's level", () => {
  const start = { level: 0, quiet_since: null, last_raise_at: null };
  const signals = { free_mem_pct: 60, mem_pressure: 1, priority_cpu_pct: 40, load1: 2 };
  const first = decideLevel(policy(), start, signals, at(0));
  assert.equal(first.level, 0);
  assert.equal(first.action, "wait");
  const early = decideLevel(policy(), first, signals, at(4));
  assert.equal(early.level, 0);
  const ready = decideLevel(policy(), early, signals, at(5));
  assert.equal(ready.level, 8);
  assert.equal(ready.action, "run");
});

test("decideLevel ramps by step when the policy sets one", () => {
  const stepped = parseFleetConfig({ machines: [{ machine: "m", policy: { ...HIVE_POLICY, step: 2, step_seconds: 60, quiet_minutes: 0 } }] }).config.machines[0].policy!;
  const signals = { free_mem_pct: 60, mem_pressure: 1, priority_cpu_pct: 40, load1: 2 };
  let state = decideLevel(stepped, { level: 0, quiet_since: null, last_raise_at: null }, signals, at(0));
  assert.equal(state.level, 2);
  state = decideLevel(stepped, state, signals, new Date(at(0).getTime() + 30_000));
  assert.equal(state.level, 2, "no raise inside step_seconds");
  state = decideLevel(stepped, state, signals, at(1));
  assert.equal(state.level, 4);
});

test("decideLevel stops at once on memory pressure or low free memory, and resets the quiet clock", () => {
  const running = { level: 8, quiet_since: at(-30).toISOString(), last_raise_at: at(-20).toISOString() };
  const pressure = decideLevel(policy(), running, { free_mem_pct: 50, mem_pressure: 2, priority_cpu_pct: 0, load1: 1 }, at(0));
  assert.deepEqual([pressure.level, pressure.action, pressure.quiet_since], [0, "stop", null]);
  const memory = decideLevel(policy(), running, { free_mem_pct: 19, mem_pressure: 1, priority_cpu_pct: 0, load1: 1 }, at(0));
  assert.deepEqual([memory.level, memory.action], [0, "stop"]);
  assert.match(memory.reason, /free memory 19%/);
});

test("decideLevel drains (no new work, stop when idle) when the priority user is busy", () => {
  const running = { level: 8, quiet_since: at(-30).toISOString(), last_raise_at: at(-20).toISOString() };
  for (const [signals, pattern] of [
    [{ free_mem_pct: 34, mem_pressure: 1, priority_cpu_pct: 0, load1: 1 }, /free memory 34%/],
    [{ free_mem_pct: 60, mem_pressure: 1, priority_cpu_pct: 501, load1: 1 }, /priority user CPU 501%/],
    [{ free_mem_pct: 60, mem_pressure: 1, priority_cpu_pct: 0, load1: 10.5 }, /load 10.5/],
    [{ free_mem_pct: 60, mem_pressure: 1, priority_cpu_pct: 0, load1: 1, busy: true, busy_reason: "render in progress" }, /render in progress/],
  ] as const) {
    const decision = decideLevel(policy(), running, signals, at(0));
    assert.deepEqual([decision.level, decision.action], [0, "drain"]);
    assert.match(decision.reason, pattern);
  }
});

test("decideLevel treats a missing signal as busy: an unmeasured machine gets no work", () => {
  const decision = decideLevel(policy(), { level: 8, quiet_since: at(-30).toISOString(), last_raise_at: null }, { free_mem_pct: 60, mem_pressure: 1, load1: 1 }, at(0));
  assert.deepEqual([decision.level, decision.action], [0, "drain"]);
  assert.match(decision.reason, /missing priority_cpu_pct/);
});

test("a machine without a policy is always on at capacity; a policy machine is off until its guard reports", () => {
  withStore((store) => {
    const view = fleetOf(store).view(lanes(), at(0));
    const [dragon, hive] = view.machines;
    assert.deepEqual([dragon.managed, dragon.level, dragon.max_level, dragon.action], [false, 12, 12, "run"]);
    assert.ok(dragon.workers.every((worker) => worker.available && worker.cap === 6));
    assert.deepEqual([hive.managed, hive.level, hive.action], [true, 0, "drain"]);
    assert.match(hive.reason, /no report from the machine guard/);
    assert.ok(hive.workers.every((worker) => !worker.available && worker.cap === 0));
  });
});

test("guard reports spin a policy machine up after the quiet minutes and down when the priority user is busy", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    const first = fleet.report("hive", { signals: QUIET, workers: { "hive-claude": { running: 0, online: false } } }, lanes(), at(0))!;
    assert.deepEqual([first.level, first.action], [0, "wait"]);
    const up = fleet.report("hive", { signals: QUIET, workers: { "hive-claude": { running: 0, online: true }, "hive-grok": { running: 1, online: true } } }, lanes(), at(5))!;
    assert.deepEqual([up.level, up.action], [8, "run"]);
    assert.deepEqual(up.workers, [
      { worker_id: "hive-claude", enabled: true, cap: 4, reason: null },
      { worker_id: "hive-grok", enabled: true, cap: 4, reason: null },
    ]);
    const hive = fleet.view(lanes(), at(5)).machines[1];
    assert.equal(hive.running, 1);
    assert.deepEqual(hive.workers.map((worker) => [worker.running, worker.free, worker.available]), [[0, 4, true], [1, 3, true]]);

    const busy = fleet.report("hive", { signals: { ...QUIET, flayr_cpu_pct: 900 }, workers: {} }, lanes(), at(6))!;
    assert.deepEqual([busy.level, busy.action], [0, "drain"]);
    assert.ok(busy.workers.every((worker) => !worker.enabled && worker.cap === 0));
    // Quiet again: the full wait applies before it comes back.
    assert.equal(fleet.report("hive", { signals: QUIET }, lanes(), at(7))!.level, 0);
    assert.equal(fleet.report("hive", { signals: QUIET }, lanes(), at(12))!.level, 8);
  });
});

test("a dispatcher's counts merge into the guard's report without moving the level or refreshing it", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("hive", { signals: QUIET, workers: { "hive-claude": { online: true }, "hive-grok": { online: true } } }, lanes(), at(0));
    fleet.report("hive", { signals: QUIET, workers: { "hive-claude": { online: true } } }, lanes(), at(5));
    // The dispatcher knows what each worker runs; it has no signals.
    const counted = fleet.report("hive", { reporter: "autopilot", workers: { "hive-claude": { running: 3 }, "hive-grok": { running: 1 } } }, lanes(), at(8))!;
    assert.deepEqual([counted.level, counted.action], [8, "run"]);
    const hive = fleet.view(lanes(), at(8)).machines[1];
    assert.deepEqual(hive.workers.map((worker) => [worker.running, worker.free]), [[3, 1], [1, 3]]);
    assert.ok(hive.signals, "the guard's signals stay");
    // It did not make the guard's report look fresh: 5 minutes after the guard's last word the machine is stale.
    assert.equal(fleet.view(lanes(), at(10)).machines[1].report_stale, true);
    // The guard's next report keeps the dispatcher's counts and its own online flag.
    fleet.report("hive", { signals: QUIET, workers: { "hive-claude": { online: true } } }, lanes(), at(11));
    assert.equal(fleet.view(lanes(), at(11)).machines[1].workers[0].running, 3);
    // Counts alone never bring a machine up.
    const cold = fleetOf(store, FLEET);
    assert.equal(cold.report("hive", { workers: { "hive-claude": { running: 0 } } }, lanes(), at(60))!.level, 0);
  });
});

test("a stale guard report takes a policy machine back to level 0", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("hive", { signals: QUIET }, lanes(), at(0));
    fleet.report("hive", { signals: QUIET }, lanes(), at(5));
    assert.equal(fleet.view(lanes(), at(6)).machines[1].level, 8);
    const stale = fleet.view(lanes(), at(10)).machines[1];
    assert.deepEqual([stale.level, stale.action, stale.report_stale], [0, "drain", true]);
    assert.match(stale.reason, /last guard report is 5 min old/);
    assert.equal(stale.signals, null);
  });
});

test("a lane that is out of credit takes its workers out on every machine, shows the reset time, and passes its share on", () => {
  withStore((store) => {
    const fleet = fleetOf(store, { ...FLEET, machines: [FLEET.machines[0], { ...FLEET.machines[1], policy: { ...HIVE_POLICY, max_level: 4 } }] });
    const capped = lanes({ "claude@ffevents": { status: "out_of_credit", effective_enabled: false, manual_reset_at: "2026-12-10T00:00:00.000Z" } });
    fleet.report("hive", { signals: QUIET }, capped, at(0));
    const decision = fleet.report("hive", { signals: QUIET }, capped, at(5))!;
    // Level 4 would all go to hive-claude; its lane is out, so hive-grok gets it.
    assert.deepEqual(decision.workers.map((worker) => [worker.worker_id, worker.cap]), [["hive-claude", 0], ["hive-grok", 4]]);
    const view = fleet.view(capped, at(5));
    const byId = new Map(view.machines.flatMap((machine) => machine.workers).map((worker) => [worker.worker_id, worker]));
    for (const id of ["dragon-claude", "hive-claude"]) {
      const worker = byId.get(id)!;
      assert.deepEqual([worker.status, worker.available, worker.reset_at], ["out_of_credit", false, "2026-12-10T00:00:00.000Z"]);
      assert.match(worker.reason!, /lane claude@ffevents is out_of_credit/);
    }
    assert.equal(byId.get("dragon-codex")!.available, true);
    // With the lane up, level 4 goes to the first worker in declared order.
    const healthy = fleet.report("hive", { signals: QUIET }, lanes(), at(6))!;
    assert.deepEqual(healthy.workers.map((worker) => worker.cap), [4, 0]);
  });
});

test("a worker on an unregistered lane or an offline runtime is not available", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.noteRuntimes({ "rt-dragon-claude": true, "rt-dragon-codex": false }, at(0));
    const view = fleet.view(lanes().filter((lane) => lane.lane_id !== "grok"), at(1));
    const dragon = view.machines[0].workers;
    assert.deepEqual(dragon.map((worker) => [worker.online, worker.available, worker.reason]), [[true, true, null], [false, false, "runtime is offline"]]);
    const grok = view.machines[1].workers[1];
    assert.deepEqual([grok.status, grok.provider], ["unregistered", null]);
    // The runtime snapshot expires: no claim either way.
    assert.equal(fleet.view(lanes(), at(10)).machines[0].workers[1].online, null);
  });
});

test("operator overrides switch a machine or one worker off and back", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    assert.equal(fleet.setMachineOverride("nowhere", "off"), false);
    assert.equal(fleet.setMachineOverride("dragon", "off", "maintenance"), true);
    let dragon = fleet.view(lanes(), at(0)).machines[0];
    assert.deepEqual([dragon.level, dragon.override], [0, "off"]);
    assert.match(dragon.reason, /switched off in Heimdall: maintenance/);
    assert.ok(dragon.workers.every((worker) => !worker.available));
    fleet.setMachineOverride("dragon", "auto");
    assert.equal(fleet.setWorkerOverride("dragon-codex", "off"), true);
    dragon = fleet.view(lanes(), at(0)).machines[0];
    assert.deepEqual(dragon.workers.map((worker) => worker.available), [true, false]);
    assert.match(dragon.workers[1].reason!, /worker switched off in Heimdall/);
    fleet.setWorkerOverride("dragon-codex", "auto");
    assert.ok(fleet.view(lanes(), at(0)).machines[0].workers.every((worker) => worker.available));

    // An override never lifts a policy machine past its guard's signals.
    fleet.report("hive", { signals: { ...QUIET, load1: 40 } }, lanes(), at(0));
    fleet.setMachineOverride("hive", "auto");
    assert.equal(fleet.view(lanes(), at(0)).machines[1].level, 0);
  });
});

test("available() filters by board and role, orders by the routing rank, and names agents to hold", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("dragon", { workers: { "dragon-claude": { running: 6 }, "dragon-codex": 2 } }, lanes(), at(0));
    const pant = fleet.available(lanes(), { board: "pant", role: "builder", laneRank: ["grok", "codex"], laneModels: new Map([["codex", "gpt-6-codex-max"], ["grok", "grok-5-fast"]]), now: at(0) });
    // hive has not reported, so only dragon-codex can take PANT build work.
    assert.deepEqual(pant.candidates.map((candidate) => candidate.worker_id), ["dragon-codex"]);
    assert.deepEqual([pant.pick!.model, pant.pick!.free, pant.pick!.agents.map((agent) => agent.name)], ["gpt-6-codex-max", 4, ["auriga-build-codex"]]);
    assert.deepEqual(pant.unavailable_agents.map((agent) => agent.name).sort(), ["pantheon-build-hive", "pantheon-build-hive-grok"]);

    const ffe = fleet.available(lanes(), { board: "FFE", role: "builder", now: at(0) });
    assert.equal(ffe.pick, null);
    assert.deepEqual(ffe.unavailable_agents.map((agent) => [agent.name, agent.role, agent.reason, agent.hold]), [
      ["flayr-build", "builder", "full (6/6)", true],
      ["flayr-build-hive", "builder", "machine hive: no report from the machine guard yet", true],
    ]);

    fleet.report("hive", { signals: QUIET }, lanes(), at(0));
    fleet.report("hive", { signals: QUIET }, lanes(), at(5));
    fleet.report("dragon", { workers: { "dragon-codex": 2 } }, lanes(), at(5));
    const ranked = fleet.available(lanes(), { board: "PANT", role: "builder", laneRank: ["grok", "codex"], laneModels: new Map([["grok", "grok-5-fast"]]), now: at(5) });
    assert.deepEqual(ranked.candidates.map((candidate) => candidate.worker_id), ["hive-grok", "dragon-codex", "hive-claude"]);
    assert.equal(ranked.pick!.model, "xai/grok-5", "a worker's pinned model wins over the routed one");
    assert.equal(ranked.candidates[2].model, "claude-fable-5-2", "no routed model: the lane's model");
  });
});

test("workers registered at runtime persist in the store; a declared worker wins and cannot be deleted", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    const bad = fleet.registerWorker({ worker_id: "x", machine: "hive" });
    assert.equal(bad.ok, false);
    const added = fleet.registerWorker({ worker_id: "hive-gemini", machine: "hive", lane_id: "gemini", runtime: "opencode", capacity: 2, agents: ["pantheon-build-hive-gemini"] });
    assert.deepEqual([added.ok, added.ok && added.shadowed], [true, false]);
    const shadow = fleet.registerWorker({ worker_id: "dragon-codex", machine: "dragon", lane_id: "codex", capacity: 1 });
    assert.equal(shadow.ok && shadow.shadowed, true);

    // A second process over the same store sees the registration.
    const other = fleetOf(store);
    const workers = other.config().workers;
    assert.ok(workers.some((worker) => worker.worker_id === "hive-gemini" && worker.agents[0].role === "builder"));
    assert.equal(workers.find((worker) => worker.worker_id === "dragon-codex")!.capacity, 6);
    assert.equal(other.removeWorker("dragon-codex"), "removed");
    assert.equal(other.removeWorker("dragon-codex"), "declared");
    assert.equal(other.removeWorker("hive-gemini"), "removed");
    assert.equal(other.removeWorker("hive-gemini"), "unknown");

    // A worker on a machine nobody declared makes it an always-on host.
    new Fleet(store, { config: { machines: [], workers: [] }, errors: [] }).registerWorker({ worker_id: "solo", machine: "newbox", lane_id: "codex", capacity: 3 });
    const solo = new Fleet(store, { config: { machines: [], workers: [] }, errors: [] }).view(lanes(), at(0));
    assert.deepEqual(solo.machines.map((machine) => [machine.machine, machine.managed, machine.level]), [["newbox", false, 3]]);
  });
});

test("parseFleetConfig drops unusable entries, and a broken spin policy never leaves its machine always on", () => {
  const { config, errors } = parseFleetConfig({
    machines: [{ machine: "dragon" }, { machine: "hive", policy: { max_level: 0 } }, { machine: "dragon" }, {}],
    workers: [
      { worker_id: "a", machine: "dragon", lane_id: "codex", capacity: 2 },
      { worker_id: "a", machine: "dragon", lane_id: "codex", capacity: 2 },
      { worker_id: "b", machine: "hive", lane_id: "codex", capacity: 2 },
      { worker_id: "c", machine: "dragon", lane_id: "codex", capacity: -1 },
      { worker_id: "d", machine: "dragon", lane_id: "codex", capacity: 1, agents: [{ name: "x", role: "boss" }] },
    ],
  });
  assert.deepEqual(config.machines.map((machine) => machine.machine), ["dragon"]);
  assert.deepEqual(config.workers.map((worker) => worker.worker_id), ["a", "d"]);
  assert.deepEqual(config.workers[1].agents, []);
  assert.equal(errors.length, 7);
  assert.ok(errors.some((error) => /workers\[2\] dropped: machine hive has an invalid declaration/.test(error)));
});

test("loadFleetConfig reads HEIMDALL_FLEET_FILE (YAML) and HEIMDALL_FLEET_JSON; JSON replaces the file's entry; a broken value is reported, not thrown", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-fleet-"));
  try {
    const file = join(dir, "fleet.yaml");
    writeFileSync(file, [
      "machines:",
      "  - machine: hive",
      "    policy: { max_level: 8, busy: { load1_above: 10 } }",
      "workers:",
      "  - { worker_id: hive-claude, machine: hive, lane_id: claude@ffevents, capacity: 4, agents: [pantheon-build-hive] }",
    ].join("\n"));
    const loaded = loadFleetConfig({ HEIMDALL_FLEET_FILE: file, HEIMDALL_FLEET_JSON: JSON.stringify({ workers: [{ worker_id: "hive-claude", machine: "hive", lane_id: "claude@ffevents", capacity: 2 }] }) });
    assert.deepEqual(loaded.errors, []);
    assert.equal(loaded.config.workers[0].capacity, 2);
    assert.deepEqual([loaded.config.machines[0].policy!.max_level, loaded.config.machines[0].policy!.quiet_minutes, loaded.config.machines[0].policy!.busy.load1_above], [8, 5, 10]);

    const broken = loadFleetConfig({ HEIMDALL_FLEET_FILE: join(dir, "missing.yaml"), HEIMDALL_FLEET_JSON: "{nope" });
    assert.deepEqual(broken.config, { machines: [], workers: [] });
    assert.equal(broken.errors.length, 2);
    assert.deepEqual(loadFleetConfig({}), { config: { machines: [], workers: [] }, errors: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("getFleetLanes reads lane health, the operator's reset time and the override from the store", () => {
  withStore((store) => {
    const registry = new LaneRegistry([
      { lane_id: "claude@ffevents", provider: "claude", credential_ref: "T", model: "claude-fable-5-2" },
      { lane_id: "codex", provider: "codex", credential_ref: "MISSING" },
    ], { resolve: (ref: string) => (ref === "T" ? "secret" : null) });
    for (const lane of registry.list()) store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
    store.recordStatus({ lane_id: "claude@ffevents", status: "out_of_credit", reason: "weekly limit", reset_at: null, signal_source: "passive", observed_at: T0.toISOString() });
    store.setManualResetAt("claude@ffevents", "2026-12-10T00:00:00.000Z");
    store.recordStatus({ lane_id: "codex", status: "up", reason: null, reset_at: null, signal_source: "passive", observed_at: T0.toISOString() });
    const [claude, codex] = getFleetLanes(registry, store);
    assert.deepEqual([claude.status, claude.effective_enabled, claude.manual_reset_at, claude.model], ["out_of_credit", false, "2026-12-10T00:00:00.000Z", "claude-fable-5-2"]);
    assert.equal(codex.effective_enabled, false, "up but no credential is not routable");
  });
});

test("renderFleetText shows per machine and per worker: running/cap, provider, status and reset time", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    assert.match(renderFleetText(new Fleet(store, { config: { machines: [], workers: [] }, errors: [] }).view([], at(0))), /no workers registered/);
    const capped = lanes({ "claude@ffevents": { status: "out_of_credit", effective_enabled: false, reset_at: "2026-12-10T00:00:00.000Z" } });
    fleet.report("dragon", { workers: { "dragon-codex": 3 } }, capped, at(0));
    const text = renderFleetText(fleet.view(capped, at(0)));
    assert.match(text, /dragon \(mdostal@dragon\): running 3, always on, capacity 12/);
    assert.match(text, /dragon-claude: claude@ffevents \(claude, claude-fable-5-2\) out_of_credit, resets 2026-12-10T00:00:00.000Z, running \?\/0 of 6, unavailable: lane claude@ffevents is out_of_credit/);
    assert.match(text, /dragon-codex: codex \(codex, gpt-6-codex\) up, running 3\/6 of 6, available/);
    assert.match(text, /hive \(dostal@hive\): running \?, level 0\/8, drain: no report from the machine guard yet/);
  });
});
