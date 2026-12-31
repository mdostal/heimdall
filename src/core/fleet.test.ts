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

// The host-b guard's rules from the ticket: start after 5 free minutes; stop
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
    { machine: "host-a", label: "operator@host-a" },
    { machine: "host-b", label: "operator@host-b", priority_user: "host-b", policy: HIVE_POLICY },
  ],
  workers: [
    { worker_id: "host-a-claude", machine: "host-a", lane_id: "claude@demo-work", runtime: "claude", runtime_id: "rt-host-a-claude", capacity: 6,
      agents: [{ name: "flayr-build", boards: ["FFE"] }, { name: "auriga-review", role: "reviewer", boards: ["PANT"] }] },
    { worker_id: "host-a-codex", machine: "host-a", lane_id: "codex", runtime: "codex", runtime_id: "rt-host-a-codex", capacity: 6,
      agents: [{ name: "auriga-build-codex", boards: ["PANT"] }] },
    { worker_id: "host-b-claude", machine: "host-b", lane_id: "claude@demo-work", runtime: "claude", runtime_id: "rt-host-b-claude", capacity: 4,
      agents: [{ name: "pantheon-build-host-b", boards: ["PANT"] }, { name: "flayr-build-host-b", boards: ["FFE"] }] },
    { worker_id: "host-b-grok", machine: "host-b", lane_id: "grok", runtime: "opencode", runtime_id: "rt-host-b-opencode", model: "xai/grok-5", capacity: 4,
      agents: [{ name: "pantheon-build-host-b-grok", boards: ["PANT"] }] },
  ],
};

function lanes(overrides: Record<string, Partial<FleetLaneInfo>> = {}): FleetLaneInfo[] {
  return [
    { lane_id: "claude@demo-work", provider: "claude", status: "up", effective_enabled: true, reset_at: null, model: "claude-fable-5-2" },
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
    const [hostA, hostB] = view.machines;
    assert.deepEqual([hostA.managed, hostA.level, hostA.max_level, hostA.action], [false, 12, 12, "run"]);
    assert.ok(hostA.workers.every((worker) => worker.available && worker.cap === 6));
    assert.deepEqual([hostB.managed, hostB.level, hostB.action], [true, 0, "drain"]);
    assert.match(hostB.reason, /no report from the machine guard/);
    assert.ok(hostB.workers.every((worker) => !worker.available && worker.cap === 0));
  });
});

test("guard reports spin a policy machine up after the quiet minutes and down when the priority user is busy", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    const first = fleet.report("host-b", { signals: QUIET, workers: { "host-b-claude": { running: 0, online: false } } }, lanes(), at(0))!;
    assert.deepEqual([first.level, first.action], [0, "wait"]);
    const up = fleet.report("host-b", { signals: QUIET, workers: { "host-b-claude": { running: 0, online: true }, "host-b-grok": { running: 1, online: true } } }, lanes(), at(5))!;
    assert.deepEqual([up.level, up.action], [8, "run"]);
    assert.deepEqual(up.workers, [
      { worker_id: "host-b-claude", enabled: true, cap: 4, reason: null },
      { worker_id: "host-b-grok", enabled: true, cap: 4, reason: null },
    ]);
    const hostB = fleet.view(lanes(), at(5)).machines[1];
    assert.equal(hostB.running, 1);
    assert.deepEqual(hostB.workers.map((worker) => [worker.running, worker.free, worker.available]), [[0, 4, true], [1, 3, true]]);

    const busy = fleet.report("host-b", { signals: { ...QUIET, flayr_cpu_pct: 900 }, workers: {} }, lanes(), at(6))!;
    assert.deepEqual([busy.level, busy.action], [0, "drain"]);
    assert.ok(busy.workers.every((worker) => !worker.enabled && worker.cap === 0));
    // Quiet again: the full wait applies before it comes back.
    assert.equal(fleet.report("host-b", { signals: QUIET }, lanes(), at(7))!.level, 0);
    assert.equal(fleet.report("host-b", { signals: QUIET }, lanes(), at(12))!.level, 8);
  });
});

test("a dispatcher's counts merge into the guard's report without moving the level or refreshing it", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("host-b", { signals: QUIET, workers: { "host-b-claude": { online: true }, "host-b-grok": { online: true } } }, lanes(), at(0));
    fleet.report("host-b", { signals: QUIET, workers: { "host-b-claude": { online: true } } }, lanes(), at(5));
    // The dispatcher knows what each worker runs; it has no signals.
    const counted = fleet.report("host-b", { reporter: "autopilot", workers: { "host-b-claude": { running: 3 }, "host-b-grok": { running: 1 } } }, lanes(), at(8))!;
    assert.deepEqual([counted.level, counted.action], [8, "run"]);
    const hostB = fleet.view(lanes(), at(8)).machines[1];
    assert.deepEqual(hostB.workers.map((worker) => [worker.running, worker.free]), [[3, 1], [1, 3]]);
    assert.ok(hostB.signals, "the guard's signals stay");
    // It did not make the guard's report look fresh: 5 minutes after the guard's last word the machine is stale.
    assert.equal(fleet.view(lanes(), at(10)).machines[1].report_stale, true);
    // The guard's next report keeps the dispatcher's counts and its own online flag.
    fleet.report("host-b", { signals: QUIET, workers: { "host-b-claude": { online: true } } }, lanes(), at(11));
    assert.equal(fleet.view(lanes(), at(11)).machines[1].workers[0].running, 3);
    // Counts alone never bring a machine up.
    const cold = fleetOf(store, FLEET);
    assert.equal(cold.report("host-b", { workers: { "host-b-claude": { running: 0 } } }, lanes(), at(60))!.level, 0);
  });
});

test("a stale guard report takes a policy machine back to level 0", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("host-b", { signals: QUIET }, lanes(), at(0));
    fleet.report("host-b", { signals: QUIET }, lanes(), at(5));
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
    const capped = lanes({ "claude@demo-work": { status: "out_of_credit", effective_enabled: false, manual_reset_at: "2026-12-10T00:00:00.000Z" } });
    fleet.report("host-b", { signals: QUIET }, capped, at(0));
    const decision = fleet.report("host-b", { signals: QUIET }, capped, at(5))!;
    // Level 4 would all go to host-b-claude; its lane is out, so host-b-grok gets it.
    assert.deepEqual(decision.workers.map((worker) => [worker.worker_id, worker.cap]), [["host-b-claude", 0], ["host-b-grok", 4]]);
    const view = fleet.view(capped, at(5));
    const byId = new Map(view.machines.flatMap((machine) => machine.workers).map((worker) => [worker.worker_id, worker]));
    for (const id of ["host-a-claude", "host-b-claude"]) {
      const worker = byId.get(id)!;
      assert.deepEqual([worker.status, worker.available, worker.reset_at], ["out_of_credit", false, "2026-12-10T00:00:00.000Z"]);
      assert.match(worker.reason!, /lane claude@demo-work is out_of_credit/);
    }
    assert.equal(byId.get("host-a-codex")!.available, true);
    // With the lane up, level 4 goes to the first worker in declared order.
    const healthy = fleet.report("host-b", { signals: QUIET }, lanes(), at(6))!;
    assert.deepEqual(healthy.workers.map((worker) => worker.cap), [4, 0]);
  });
});

test("a worker on an unregistered lane or an offline runtime is not available", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.noteRuntimes({ "rt-host-a-claude": true, "rt-host-a-codex": false }, at(0));
    const view = fleet.view(lanes().filter((lane) => lane.lane_id !== "grok"), at(1));
    const hostA = view.machines[0].workers;
    assert.deepEqual(hostA.map((worker) => [worker.online, worker.available, worker.reason]), [[true, true, null], [false, false, "runtime is offline"]]);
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
    assert.equal(fleet.setMachineOverride("host-a", "off", "maintenance"), true);
    let hostA = fleet.view(lanes(), at(0)).machines[0];
    assert.deepEqual([hostA.level, hostA.override], [0, "off"]);
    assert.match(hostA.reason, /switched off in Heimdall: maintenance/);
    assert.ok(hostA.workers.every((worker) => !worker.available));
    fleet.setMachineOverride("host-a", "auto");
    assert.equal(fleet.setWorkerOverride("host-a-codex", "off"), true);
    hostA = fleet.view(lanes(), at(0)).machines[0];
    assert.deepEqual(hostA.workers.map((worker) => worker.available), [true, false]);
    assert.match(hostA.workers[1].reason!, /worker switched off in Heimdall/);
    fleet.setWorkerOverride("host-a-codex", "auto");
    assert.ok(fleet.view(lanes(), at(0)).machines[0].workers.every((worker) => worker.available));

    // An override never lifts a policy machine past its guard's signals.
    fleet.report("host-b", { signals: { ...QUIET, load1: 40 } }, lanes(), at(0));
    fleet.setMachineOverride("host-b", "auto");
    assert.equal(fleet.view(lanes(), at(0)).machines[1].level, 0);
  });
});

test("available() filters by board and role, orders by the routing rank, and names agents to hold", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.report("host-a", { workers: { "host-a-claude": { running: 6 }, "host-a-codex": 2 } }, lanes(), at(0));
    const pant = fleet.available(lanes(), { board: "pant", role: "builder", laneRank: ["grok", "codex"], laneModels: new Map([["codex", "gpt-6-codex-max"], ["grok", "grok-5-fast"]]), now: at(0) });
    // host-b has not reported, so only host-a-codex can take PANT build work.
    assert.deepEqual(pant.candidates.map((candidate) => candidate.worker_id), ["host-a-codex"]);
    assert.deepEqual([pant.pick!.model, pant.pick!.free, pant.pick!.agents.map((agent) => agent.name)], ["gpt-6-codex-max", 4, ["auriga-build-codex"]]);
    assert.deepEqual(pant.unavailable_agents.map((agent) => agent.name).sort(), ["pantheon-build-host-b", "pantheon-build-host-b-grok"]);

    const ffe = fleet.available(lanes(), { board: "FFE", role: "builder", now: at(0) });
    assert.equal(ffe.pick, null);
    assert.deepEqual(ffe.unavailable_agents.map((agent) => [agent.name, agent.role, agent.reason, agent.hold]), [
      ["flayr-build", "builder", "full (6/6)", true],
      ["flayr-build-host-b", "builder", "machine host-b: no report from the machine guard yet", true],
    ]);

    fleet.report("host-b", { signals: QUIET }, lanes(), at(0));
    fleet.report("host-b", { signals: QUIET }, lanes(), at(5));
    fleet.report("host-a", { workers: { "host-a-codex": 2 } }, lanes(), at(5));
    const ranked = fleet.available(lanes(), { board: "PANT", role: "builder", laneRank: ["grok", "codex"], laneModels: new Map([["grok", "grok-5-fast"]]), now: at(5) });
    assert.deepEqual(ranked.candidates.map((candidate) => candidate.worker_id), ["host-b-grok", "host-a-codex", "host-b-claude"]);
    assert.equal(ranked.pick!.model, "xai/grok-5", "a worker's pinned model wins over the routed one");
    assert.equal(ranked.candidates[2].model, "claude-fable-5-2", "no routed model: the lane's model");
  });
});

test("workers registered at runtime persist in the store; a declared worker wins and cannot be deleted", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    const bad = fleet.registerWorker({ worker_id: "x", machine: "host-b" });
    assert.equal(bad.ok, false);
    const added = fleet.registerWorker({ worker_id: "host-b-gemini", machine: "host-b", lane_id: "gemini", runtime: "opencode", capacity: 2, agents: ["pantheon-build-host-b-gemini"] });
    assert.deepEqual([added.ok, added.ok && added.shadowed], [true, false]);
    const shadow = fleet.registerWorker({ worker_id: "host-a-codex", machine: "host-a", lane_id: "codex", capacity: 1 });
    assert.equal(shadow.ok && shadow.shadowed, true);

    // A second process over the same store sees the registration.
    const other = fleetOf(store);
    const workers = other.config().workers;
    assert.ok(workers.some((worker) => worker.worker_id === "host-b-gemini" && worker.agents[0].role === "builder"));
    assert.equal(workers.find((worker) => worker.worker_id === "host-a-codex")!.capacity, 6);
    assert.equal(other.removeWorker("host-a-codex"), "removed");
    assert.equal(other.removeWorker("host-a-codex"), "declared");
    assert.equal(other.removeWorker("host-b-gemini"), "removed");
    assert.equal(other.removeWorker("host-b-gemini"), "unknown");

    // A worker on a machine nobody declared makes it an always-on host.
    new Fleet(store, { config: { machines: [], workers: [] }, errors: [] }).registerWorker({ worker_id: "solo", machine: "newbox", lane_id: "codex", capacity: 3 });
    const solo = new Fleet(store, { config: { machines: [], workers: [] }, errors: [] }).view(lanes(), at(0));
    assert.deepEqual(solo.machines.map((machine) => [machine.machine, machine.managed, machine.level]), [["newbox", false, 3]]);
  });
});

test("parseFleetConfig drops unusable entries, and a broken spin policy never leaves its machine always on", () => {
  const { config, errors } = parseFleetConfig({
    machines: [{ machine: "host-a" }, { machine: "host-b", policy: { max_level: 0 } }, { machine: "host-a" }, {}],
    workers: [
      { worker_id: "a", machine: "host-a", lane_id: "codex", capacity: 2 },
      { worker_id: "a", machine: "host-a", lane_id: "codex", capacity: 2 },
      { worker_id: "b", machine: "host-b", lane_id: "codex", capacity: 2 },
      { worker_id: "c", machine: "host-a", lane_id: "codex", capacity: -1 },
      { worker_id: "d", machine: "host-a", lane_id: "codex", capacity: 1, agents: [{ name: "x", role: "boss" }] },
    ],
  });
  assert.deepEqual(config.machines.map((machine) => machine.machine), ["host-a"]);
  assert.deepEqual(config.workers.map((worker) => worker.worker_id), ["a", "d"]);
  assert.deepEqual(config.workers[1].agents, []);
  assert.equal(errors.length, 7);
  assert.ok(errors.some((error) => /workers\[2\] dropped: machine host-b has an invalid declaration/.test(error)));
});

test("loadFleetConfig reads HEIMDALL_FLEET_FILE (YAML) and HEIMDALL_FLEET_JSON; JSON replaces the file's entry; a broken value is reported, not thrown", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-fleet-"));
  try {
    const file = join(dir, "fleet.yaml");
    writeFileSync(file, [
      "machines:",
      "  - machine: host-b",
      "    policy: { max_level: 8, busy: { load1_above: 10 } }",
      "workers:",
      "  - { worker_id: host-b-claude, machine: host-b, lane_id: claude@demo-work, capacity: 4, agents: [pantheon-build-host-b] }",
    ].join("\n"));
    const loaded = loadFleetConfig({ HEIMDALL_FLEET_FILE: file, HEIMDALL_FLEET_JSON: JSON.stringify({ workers: [{ worker_id: "host-b-claude", machine: "host-b", lane_id: "claude@demo-work", capacity: 2 }] }) });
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
      { lane_id: "claude@demo-work", provider: "claude", credential_ref: "T", model: "claude-fable-5-2" },
      { lane_id: "codex", provider: "codex", credential_ref: "MISSING" },
    ], { resolve: (ref: string) => (ref === "T" ? "secret" : null) });
    for (const lane of registry.list()) store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
    store.recordStatus({ lane_id: "claude@demo-work", status: "out_of_credit", reason: "weekly limit", reset_at: null, signal_source: "passive", observed_at: T0.toISOString() });
    store.setManualResetAt("claude@demo-work", "2026-12-10T00:00:00.000Z");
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
    const capped = lanes({ "claude@demo-work": { status: "out_of_credit", effective_enabled: false, reset_at: "2026-12-10T00:00:00.000Z" } });
    fleet.report("host-a", { workers: { "host-a-codex": 3 } }, capped, at(0));
    const text = renderFleetText(fleet.view(capped, at(0)));
    assert.match(text, /host-a \(operator@host-a\): running 3, always on, capacity 12/);
    assert.match(text, /host-a-claude: claude@demo-work \(claude, claude-fable-5-2\) out_of_credit, resets 2026-12-10T00:00:00.000Z, running \?\/0 of 6, unavailable: lane claude@demo-work is out_of_credit/);
    assert.match(text, /host-a-codex: codex \(codex, gpt-6-codex\) up, running 3\/6 of 6, available/);
    assert.match(text, /host-b \(operator@host-b\): running \?, level 0\/8, drain: no report from the machine guard yet/);
  });
});

test("PANT-4517: a workspace-scoped runtime snapshot does not mark other workspaces offline", () => {
  withStore((store) => {
    const fleet = fleetOf(store);
    fleet.noteRuntimes({ "rt-host-a-claude": true }, at(0));
    const codex = fleet.view(lanes(), at(1)).machines[0].workers[1];
    assert.equal(codex.online, null);
    assert.equal(codex.available, true);
    fleet.report("host-a", { workers: { "host-a-codex": { online: false } } }, lanes(), at(1));
    assert.equal(fleet.view(lanes(), at(1)).machines[0].workers[1].available, false);
  });
});

test("PANT-4768: a worker with fallback lanes stays available on the first lane that is up, and returns to its own", () => {
  withStore((store) => {
    const down = { status: "out_of_credit" as const, effective_enabled: false, reset_at: "2026-12-06T19:00:00.000Z" };
    const [home] = lanes();
    const api = (lane_id: string, extra: Partial<FleetLaneInfo> = {}): FleetLaneInfo => ({ ...home!, lane_id, ...extra });
    const fleet = fleetOf(store, {
      machines: [{ machine: "host-a" }],
      workers: [{ worker_id: "w", machine: "host-a", lane_id: "claude@demo-work", fallback_lanes: ["api@one", "api@two"], capacity: 2, account: "demo", agents: ["builder"] }],
    });
    const pick = (known: FleetLaneInfo[]) => fleet.available(known, { now: at(0) }).candidates.map((c) => c.lane_id);

    assert.deepEqual(pick([api("claude@demo-work"), api("api@one"), api("api@two")]), ["claude@demo-work"]);
    assert.deepEqual(pick([api("claude@demo-work", down), api("api@one"), api("api@two")]), ["api@one"]);
    assert.deepEqual(pick([api("claude@demo-work", down), api("api@one", down), api("api@two")]), ["api@two"]);
    // A lane Heimdall doesn't know is skipped, never assumed usable.
    assert.deepEqual(pick([api("claude@demo-work", down), api("api@two")]), ["api@two"]);
    assert.deepEqual(pick([api("claude@demo-work", down), api("api@one", down), api("api@two", down)]), []);
    assert.deepEqual(pick([api("claude@demo-work"), api("api@one", down), api("api@two", down)]), ["claude@demo-work"]);
    // Callers read per_run_lane so they don't bench the agent for an earlier run's limit.
    assert.equal(fleet.available([api("claude@demo-work")], { now: at(0) }).candidates[0]!.per_run_lane, true);
    assert.equal(fleet.available([api("claude@demo-work", down)], { now: at(0) }).unavailable_agents[0]!.per_run_lane, true);
  });
});

test("PANT-4768: fallback_lanes must be a list of lane ids", () => {
  const parsed = parseFleetConfig({ machines: [{ machine: "m" }], workers: [{ worker_id: "w", machine: "m", lane_id: "l", capacity: 1, fallback_lanes: "api", agents: ["a"] }] });
  assert.equal(parsed.config.workers.length, 0);
  assert.match(parsed.errors.join("\n"), /fallback_lanes must be a list of lane ids/);
});
