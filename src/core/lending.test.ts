import { spawn, spawnSync } from "node:child_process";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { LaneRegistry, type LaneDeclaration } from "./lane-registry.js";
import { StateStore } from "./state-store.js";
import { lendingStatus, observeSubscription, setLending } from "./lending.js";
import { getAvailableRoute, getScoredRoute, useRouteLedgerPath } from "./route-selector.js";
import { Fleet, getFleetLanes, parseFleetConfig } from "./fleet.js";
import { RotationController } from "./rotation-controller.js";
import { planAgentFailover } from "./agent-failover.js";
import { createHttpServer, getLaneStatuses } from "../api/http-server.js";
import { createOperatorTokenGuard } from "../api/operator-token.js";
import { configureLaneSharing, DEFAULT_LANE_SHARING } from "./lane-sharing.js";

// The lanes below named claude@team are shared by config (PANT-4999).
configureLaneSharing({ ...DEFAULT_LANE_SHARING, shared_lanes: ["claude@team"] });

useRouteLedgerPath(":memory:");
const shared = "claude@team";
const first = "claude@owner-a";
const second = "claude@owner-b";
const now = new Date("2026-12-30T11:00:00Z");
const iso = (ms: number) => new Date(now.getTime() + ms).toISOString();
const policy = { enabled: true, window_hours: 3, below_percent: 55, reserve_percent: 20 };
const sample = {
  runtime_id: "box-" + first, observed_at: now.toISOString(), operator_active: false,
  weekly_all_models: { used_percent: 40, resets_at: iso(3 * 3600000) },
  five_hour: { used_percent: 12, resets_at: iso(3600000) },
};
function setup(store: StateStore, ids = [shared, first, second]) {
  const declarations = ids.map((lane_id): LaneDeclaration => ({
    lane_id, provider: "claude", model: "claude-opus-5-5", credential_ref: lane_id,
    ...([first, second].includes(lane_id) ? { source: "multica", multica_runtime_id: "box-" + lane_id, credential_ref: "" } : {}),
  }));
  const registry = new LaneRegistry(declarations, { resolve: ref => ref.startsWith("claude-api@") ? "sk-ant-api-fixture" : "sk-ant-oat01-fixture" });
  for (const lane of registry.list()) {
    store.upsertLane(lane);
    store.recordStatus({ lane_id: lane.lane_id, status: lane.lane_id === shared ? "out_of_credit" : "up",
      signal_source: "active_probe", observed_at: now.toISOString(), reason: null, reset_at: null });
  }
  return registry;
}

test("off survives shared exhaustion, forced enable, rotation, max usage and agent failover", t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store, [shared, first, second, "legacy-oauth"]);
  for (const id of [first, second, "legacy-oauth"]) {
    const lane = registry.get(id)!;
    assert.equal(lendingStatus(store, lane, now)?.enabled, false);
    assert.ok(observeSubscription(store, lane, { ...sample, runtime_id: lane.multica_runtime_id }, now));
    store.setManualOverride(id, "enabled");
    store.setLaneMaxUsage(id, null, iso(3600000), now);
  }
  assert.equal(getAvailableRoute("build", registry, store, { now }), null);
  assert.deepEqual(getScoredRoute({ task_id: "off", task_type: "build" }, registry, store, { now }).ranked_candidates, []);
  assert.ok(getFleetLanes(registry, store, now).every(l => !l.effective_enabled));
  assert.throws(() => new RotationController(registry, store).getActiveAccount());
  const [plan] = planAgentFailover({ lane_env: {}, agents: [{ agent_id: "a", name: null, lanes: [shared, first, second, "legacy-oauth"], min_level: "premium" }] }, registry, store, null);
  assert.ok(plan.held);
  assert.ok(plan.candidates.slice(1).every(c => !c.eligible && c.reason?.includes("personal")));
});

for (const [reason, changes] of Object.entries({
  lending: {},
  operator_active: { operator_active: true },
  activity_unknown: { operator_active: null },
  outside_window: { weekly_all_models: { ...sample.weekly_all_models, resets_at: iso(10800001) } },
  threshold: { weekly_all_models: { ...sample.weekly_all_models, used_percent: 55 } },
  reserve: { weekly_all_models: { ...sample.weekly_all_models, used_percent: 80 } },
  session_reserve: { five_hour: { ...sample.five_hour, used_percent: 80 } },
  weekly_reset: { weekly_all_models: { ...sample.weekly_all_models, resets_at: iso(0) } },
  session_reset: { five_hour: { ...sample.five_hour, resets_at: iso(0) } },
  usage_unknown: { five_hour: undefined },
  percent_unknown: { weekly_all_models: { ...sample.weekly_all_models, used_percent: null } },
  reset_unknown: { five_hour: { used_percent: 0 } },
})) {
  test("dispatch and fleet agree on " + reason, t => {
    const store = new StateStore();
    t.after(() => store.close());
    const registry = setup(store);
    const lane = registry.get(first)!;
    assert.ok(setLending(store, lane, policy));
    assert.ok(observeSubscription(store, lane, { ...sample, ...changes }, now));
    const expected = reason === "lending" ? first : null;
    assert.equal(lendingStatus(store, lane, now)?.reason, reason === "session_reserve" ? "reserve" : reason.endsWith("_unknown") && reason !== "activity_unknown" ? "usage_unknown" : reason);
    const route = getAvailableRoute("build", registry, store, { now });
    assert.equal(route?.lane_id ?? null, expected);
    const scored = getScoredRoute({ task_id: reason, task_type: "build" }, registry, store, { now });
    assert.equal(scored.chosen_lane, expected);
    if (expected) {
      assert.equal(scored.multica_runtime_id, lane.multica_runtime_id);
      assert.equal(route?.["token-ref"], "");
    }
    assert.deepEqual(getLaneStatuses(registry, store, undefined, now).filter(l => l.effective_enabled).map(l => l.lane_id), expected ? [first] : []);
  });
}

test("withdraw on stale data, active report, missing usage, reset and explicit off", t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store);
  const lane = registry.get(first)!;
  const at = (ms: number) => new Date(iso(ms));
  const allowed = (ms: number) => getAvailableRoute("build", registry, store, { now: at(ms) })?.lane_id;
  assert.ok(setLending(store, lane, policy));
  assert.ok(observeSubscription(store, lane, sample, now));
  assert.equal(allowed(0), first);
  assert.equal(allowed(60000), undefined);
  assert.ok(observeSubscription(store, lane, { ...sample, observed_at: iso(61000), operator_active: true }, at(61000)));
  assert.equal(observeSubscription(store, lane, sample, at(61000)), false);
  assert.equal(allowed(61000), undefined);
  assert.ok(observeSubscription(store, lane, { runtime_id: lane.multica_runtime_id, observed_at: iso(62000), operator_active: false }, at(62000)));
  assert.equal(allowed(62000), undefined);
  assert.ok(observeSubscription(store, lane, { ...sample, observed_at: iso(63000), weekly_all_models: { used_percent: 0, resets_at: iso(64000) } }, at(63000)));
  assert.equal(allowed(63000), first);
  assert.equal(allowed(64000), undefined);
  assert.ok(setLending(store, lane, { enabled: false }));
  assert.equal(allowed(63000), undefined);
});

test("durable consent is scoped to the original account and box", t => {
  const dir = mkdtempSync(join(tmpdir(), "loan-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [previous, enabled] of [[false, true], [true, false], [false, false]]) {
    const store = new StateStore(join(dir, "test.db"));
    try {
      const registry = setup(store);
      const lane = registry.get(first)!;
      assert.equal(lendingStatus(store, lane, now)?.enabled, previous);
      assert.ok(setLending(store, lane, enabled ? policy : { enabled }));
      assert.equal(lendingStatus(store, registry.get(second)!, now)?.enabled, false);
      assert.equal(lendingStatus(store, { ...lane, multica_runtime_id: "replacement" }, now)?.enabled, false);
    } finally { store.close(); }
  }
});

test("each account reports its own usage and routes its API key independently", t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store);
  for (const [index, lane] of registry.list().entries()) {
    assert.ok(observeSubscription(store, lane, { ...sample, runtime_id: lane.multica_runtime_id, five_hour: { ...sample.five_hour, used_percent: index } }, now));
    const api = lane.lane_id.replace("claude@", "claude-api@");
    const keys = setup(store, [api]);
    assert.equal(getAvailableRoute("build", keys, store, { now })?.lane_id, api);
    assert.equal(setLending(store, keys.get(api)!, policy), false);
  }
  assert.deepEqual(registry.list().map(l => lendingStatus(store, l, now)?.five_hour?.used_percent), [0, 1, 2]);
});

test("HTTP requires operator authorization even with dev writes open and rejects paid fields", async t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store);
  for (const open of [true, false]) {
    const guard = open
      ? { mode: "open" as const, check: async () => ({ ok: true as const }) }
      : createOperatorTokenGuard({ PANTHEON_OPERATOR_TOKEN: "fixture" });
    const server = createHttpServer(registry, store, undefined, undefined, async () => new Response("", { status: 503 }),
      undefined, undefined, undefined, undefined, undefined, false, undefined, guard);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      const url = "http://127.0.0.1:" + address.port + "/lanes/" + encodeURIComponent(first) + "/";
      const post = (data: object, auth = true, path = "lending") => fetch(url + path, { method: "POST",
        headers: auth ? { authorization: "Bearer fixture" } : {}, body: JSON.stringify(data) });
      assert.equal((await post(policy, false)).status, open ? 403 : 401);
      if (open) continue;
      assert.equal((await post({ ...policy, spend_cap: 0 })).status, 400);
      assert.equal((await post({ enabled: true }, true, "subscription-usage")).status, 400);
      assert.equal((await post(policy)).status, 200);
      const report = await post({ ...sample, observed_at: new Date().toISOString(), operator_active: true }, true, "subscription-usage");
      assert.equal(report.status, 200);
      assert.equal((await report.json()).reason, "operator_active");
      const relay = spawn(process.execPath, ["bin/subscription-report.js", "--post", first], {
        env: { HEIMDALL_URL: new URL(url).origin, PANTHEON_OPERATOR_TOKEN: "fixture" }, timeout: 10000,
      });
      relay.stdin.end(JSON.stringify({ observed_at: new Date().toISOString(), runtime_id: sample.runtime_id,
        operator_active: false, rate_limits: { seven_day: { used_percentage: 17 } } }));
      const [code] = await once(relay, "exit");
      assert.equal(code, 0);
      const current = await (await fetch(url + "lending")).json();
      assert.equal(current.weekly_all_models.used_percent, 17);
      assert.equal(current.weekly_all_models.resets_at, null);
      assert.equal(current.five_hour.used_percent, null);
      assert.equal(current.reason, "usage_unknown");
      assert.equal((await post({ enabled: false })).status, 200);
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
  }
});

test("box reader forwards only observed status-line fields and rejects mismatched or shared runtimes", t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store);
  const lane = registry.get(first)!;
  const read = spawnSync(process.execPath, ["bin/subscription-report.js"], { encoding: "utf8", input: JSON.stringify({
    runtime_id: lane.multica_runtime_id, observed_at: sample.observed_at, operator_active: false,
    session_id: "private", rate_limits: {
      seven_day: { used_percentage: 40, resets_at: Date.parse(iso(10800000)) / 1000 },
      five_hour: { used_percentage: 12, resets_at: Date.parse(iso(3600000)) / 1000 },
      spend_limit: { used_percentage: 50 },
    },
  }) });
  assert.equal(read.status, 0);
  assert.equal(read.stderr, "");
  const report = JSON.parse(read.stdout);
  assert.deepEqual(report, sample);
  assert.equal(observeSubscription(store, registry.get(second)!, report, now), false);
  assert.ok(observeSubscription(store, lane, report, now));
  assert.ok(setLending(store, lane, policy));
  assert.equal(getAvailableRoute("build", registry, store, { now })?.lane_id, first);
  registry.register({ lane_id: "claude@collision", provider: "claude", credential_ref: "", source: "multica", multica_runtime_id: lane.multica_runtime_id });
  assert.equal(getAvailableRoute("build", registry, store, { now }), null);
});

test("fleet drains new starts on activity and preserves running work on the original box", t => {
  const store = new StateStore();
  t.after(() => store.close());
  const registry = setup(store);
  const lane = registry.get(first)!;
  const fleet = new Fleet(store, parseFleetConfig({
    machines: [{ machine: "host" }],
    workers: ["correct", "other"].map(worker_id => ({
      worker_id, machine: "host", lane_id: first, runtime: "claude", capacity: 2,
      runtime_id: worker_id === "correct" ? lane.multica_runtime_id : "other-box",
      agents: [{ name: worker_id, boards: ["TEST"] }],
    })),
  }));
  assert.ok(setLending(store, lane, policy));
  assert.ok(observeSubscription(store, lane, sample, now));
  const lanes = () => getFleetLanes(registry, store, now);
  fleet.report("host", { workers: { correct: { running: 1, online: true } } }, lanes(), now);
  assert.deepEqual(fleet.available(lanes(), { now }).candidates.map(c => c.worker_id), ["correct"]);
  assert.ok(observeSubscription(store, lane, { ...sample, operator_active: true }, now));
  assert.equal(observeSubscription(store, lane, sample, now), false);
  assert.deepEqual(fleet.available(lanes(), { now }).candidates, []);
  assert.equal(fleet.view(lanes(), now).machines[0].workers[0].running, 1);
});
