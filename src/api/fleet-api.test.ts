// PANT-1948: the fleet HTTP surface.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { createHttpServer } from "./http-server.js";
import { Fleet, parseFleetConfig } from "../core/fleet.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

// PANT-2108: write routes need the operator token; these tests send a valid one.
useTestOperatorToken();

const FLEET = {
  machines: [
    { machine: "host-a" },
    { machine: "host-b", label: "operator@host-b", priority_user: "host-b", policy: { max_level: 8, quiet_minutes: 0, stop: { free_mem_pct_below: 20, mem_pressure_at_least: 2 }, busy: { free_mem_pct_below: 35, priority_cpu_pct_above: 500, load1_above: 10 } } },
  ],
  workers: [
    { worker_id: "host-a-codex", machine: "host-a", lane_id: "codex", runtime: "codex", capacity: 6, agents: [{ name: "auriga-build-codex", boards: ["PANT"] }] },
    { worker_id: "host-b-claude", machine: "host-b", lane_id: "claude@demo-work", runtime: "claude", capacity: 4, agents: [{ name: "pantheon-build-host-b", boards: ["PANT"] }, { name: "flayr-build-host-b", boards: ["FFE"] }] },
    { worker_id: "host-b-grok", machine: "host-b", lane_id: "grok", runtime: "opencode", capacity: 4, agents: [{ name: "pantheon-build-host-b-grok", boards: ["PANT"] }] },
  ],
};

async function withServer(fn: (base: string, store: StateStore) => Promise<void>): Promise<void> {
  const store = new StateStore(":memory:");
  const registry = new LaneRegistry([
    { lane_id: "claude@demo-work", provider: "claude", credential_ref: "T", model: "claude-fable-5-2" },
    { lane_id: "codex", provider: "codex", credential_ref: "T" },
    { lane_id: "grok", provider: "xai", credential_ref: "T" },
  ], { resolve: () => "secret" });
  const observed_at = new Date().toISOString();
  for (const lane of registry.list()) {
    store.upsertLane({ lane_id: lane.lane_id, provider: lane.provider, credential_ref: lane.credential_ref });
    store.recordStatus({ lane_id: lane.lane_id, status: "up", reason: null, reset_at: null, signal_source: "passive", observed_at });
  }
  const offline = (async () => new Response("{}", { status: 503 })) as typeof fetch;
  const server = createHttpServer(registry, store, undefined, undefined, offline, undefined, undefined, undefined, undefined, "http://127.0.0.1:9", false, new Fleet(store, parseFleetConfig(FLEET)));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, store);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
}

const post = (url: string, body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const QUIET = { free_mem_pct: 60, mem_pressure: 1, flayr_cpu_pct: 40, load1: 2 };

test("GET /fleet lists machines and workers; a guard report spins host-b up and a busy one spins it down", async () => {
  await withServer(async (base) => {
    let view = await (await fetch(`${base}/fleet`)).json();
    assert.equal(view.configured, true);
    assert.deepEqual(view.machines.map((m: any) => [m.machine, m.managed, m.level]), [["host-a", false, 6], ["host-b", true, 0]]);

    const up = await post(`${base}/fleet/machines/host-b/report`, { signals: QUIET, workers: { "host-b-claude": { running: 2, online: true } }, reporter: "host-b-guard" });
    assert.equal(up.status, 200);
    const decision = await up.json();
    assert.deepEqual([decision.level, decision.action], [8, "run"]);
    assert.deepEqual(decision.workers.map((w: any) => [w.worker_id, w.enabled, w.cap]), [["host-b-claude", true, 4], ["host-b-grok", true, 4]]);

    view = await (await fetch(`${base}/fleet`)).json();
    const claude = view.machines[1].workers[0];
    assert.deepEqual([claude.provider, claude.running, claude.cap, claude.capacity, claude.available], ["claude", 2, 4, 4, true]);
    assert.equal(view.machines[1].signals.priority_cpu_pct, 40);

    const down = await (await post(`${base}/fleet/machines/host-b/report`, { signals: { ...QUIET, flayr_cpu_pct: 800 } })).json();
    assert.deepEqual([down.level, down.action], [0, "drain"]);

    assert.equal((await post(`${base}/fleet/machines/nowhere/report`, {})).status, 404);
  });
});

test("an out_of_credit lane with a recovery time shows on its workers and takes them out of /fleet/available", async () => {
  await withServer(async (base, store) => {
    await post(`${base}/fleet/machines/host-b/report`, { signals: QUIET });
    store.recordStatus({ lane_id: "claude@demo-work", status: "out_of_credit", reason: "weekly limit", reset_at: null, signal_source: "passive", observed_at: new Date().toISOString() });
    store.setManualResetAt("claude@demo-work", "2026-12-10T00:00:00.000Z");

    const view = await (await fetch(`${base}/fleet`)).json();
    const claude = view.machines[1].workers[0];
    assert.deepEqual([claude.status, claude.available, claude.reset_at], ["out_of_credit", false, "2026-12-10T00:00:00.000Z"]);

    const pant = await (await fetch(`${base}/fleet/available?board=PANT&role=builder`)).json();
    assert.deepEqual(pant.candidates.map((c: any) => c.worker_id).sort(), ["host-a-codex", "host-b-grok"]);
    assert.deepEqual(pant.unavailable_agents.map((a: any) => a.name), ["pantheon-build-host-b"]);
    assert.equal(pant.routing, null);

    const ffe = await (await fetch(`${base}/fleet/available?board=FFE`)).json();
    assert.equal(ffe.pick, null);
    assert.match(ffe.unavailable_agents[0].reason, /out_of_credit/);
    // A lane that is out is not a hold: the caller may move its work elsewhere.
    assert.equal(ffe.unavailable_agents[0].hold, false);

    const status = await (await fetch(`${base}/status`)).json();
    assert.equal(status.fleet.machines.length, 2);
    assert.equal(status.fleet.machines[1].workers[0].reset_at, "2026-12-10T00:00:00.000Z");
  });
});

test("/fleet/available validates role and task-type and reports the routing it used", async () => {
  await withServer(async (base) => {
    assert.equal((await fetch(`${base}/fleet/available?role=boss`)).status, 400);
    assert.equal((await fetch(`${base}/fleet/available?task-type=dance`)).status, 400);
    const routed = await fetch(`${base}/fleet/available?board=PANT&role=builder&task-type=build`);
    assert.equal(routed.status, 200);
    const body = await routed.json();
    assert.equal(body.routing.task_type, "build");
    assert.ok(body.candidates.some((c: any) => c.worker_id === "host-a-codex"));
  });
});

test("overrides switch a machine or worker off and back; registration persists; a declared worker cannot be deleted", async () => {
  await withServer(async (base) => {
    assert.equal((await post(`${base}/fleet/machines/host-a/override`, { state: "on" })).status, 400);
    assert.equal((await post(`${base}/fleet/machines/nowhere/override`, { state: "off" })).status, 404);
    const off = await (await post(`${base}/fleet/machines/host-a/override`, { state: "off", reason: "maintenance" })).json();
    assert.deepEqual([off.fleet.machines[0].level, off.fleet.machines[0].override], [0, "off"]);
    const auto = await (await post(`${base}/fleet/machines/host-a/override`, { state: "auto" })).json();
    assert.equal(auto.fleet.machines[0].level, 6);
    const worker = await (await post(`${base}/fleet/workers/host-a-codex/override`, { state: "off" })).json();
    assert.equal(worker.fleet.machines[0].workers[0].available, false);

    assert.equal((await post(`${base}/fleet/workers`, { worker_id: "x" })).status, 400);
    const added = await post(`${base}/fleet/workers`, { worker_id: "host-b-gemini", machine: "host-b", lane_id: "gemini", runtime: "opencode", capacity: 2, agents: ["pantheon-build-host-b-gemini"] });
    assert.equal(added.status, 201);
    const view = await (await fetch(`${base}/fleet`)).json();
    const gemini = view.machines[1].workers.find((w: any) => w.worker_id === "host-b-gemini");
    assert.equal(gemini.status, "unregistered", "its lane is not declared in Heimdall yet");
    assert.equal((await fetch(`${base}/fleet/workers/host-b-gemini`, { method: "DELETE" })).status, 200);
    assert.equal((await fetch(`${base}/fleet/workers/host-b-gemini`, { method: "DELETE" })).status, 404);
    assert.equal((await fetch(`${base}/fleet/workers/host-b-claude`, { method: "DELETE" })).status, 409);
    assert.equal((await fetch(`${base}/fleet/nope/x/y/z`)).status, 404);
  });
});
