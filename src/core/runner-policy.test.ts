import { test } from "node:test";
import assert from "node:assert/strict";
import { RunnerPolicy, runnerMode, type PolicyInput, type LaneRunnerPolicy } from "./runner-policy.js";
import { desiredRunnerMode, laneHeldOff, laneForcedOn } from "../../test/fixtures/pantheon-runner-policy.js";
import { loadLaneDeclarations, LaneRegistry } from "./lane-registry.js";
import { loadRunnerPolicies, parseRunnerPolicy } from "./runner-policy-config.js";

const now = new Date("2026-12-30T12:00:00Z");
const home: PolicyInput = { lane_id: "home", provider: "claude", status: "down", signal_state: "fresh" };
const target: PolicyInput = { lane_id: "target", provider: "claude", status: "up", signal_state: "fresh" };
const decide = (lanes: PolicyInput[], policies: Record<string, LaneRunnerPolicy> = {}) => new RunnerPolicy().decide(lanes, policies, now).get("home")!;

test("runner mode parity with pinned Pantheon desiredRunnerMode + operator hold/force logic (180 combinations)", () => {
  for (const status of ["up", "degraded", "down", "out_of_credit"] as const)
    for (const manual_override of [null, "disabled", "enabled"] as const)
      for (const override_until of [null, "invalid", "2026-12-30T11:59:59Z", now.toISOString(), "2026-12-30T12:01:00Z"])
        for (const effective_enabled of [undefined, false, true]) {
          const lane = { ...home, status, manual_override, override_until, effective_enabled };
          const expected = laneHeldOff(lane, +now) ? "paused" : desiredRunnerMode(laneForcedOn(lane, +now) ? "up" : status);
          assert.equal(runnerMode(lane, +now), expected, JSON.stringify(lane));
        }
});

test("failover uses ordered allow-list, permits named personal/cross-provider targets and clears model", () => {
  const policies = { home: parseRunnerPolicy({ failover: { to: ["missing", "home", "bad", "target"] } }), target: { personal: true } };
  assert.deepEqual(decide([home, { ...target, provider: "codex" }, { ...target, lane_id: "bad", status: "down" }], policies).failover, { lane: "target", model: "" });
  policies.home = parseRunnerPolicy({ failover: { to: [{ lane: "target", model: "custom" }] } });
  assert.deepEqual(decide([home, target], policies).failover, { lane: "target", model: "custom" });
});

test("legacy fallback is same-provider non-personal; explicit empty allow-list disables it", () => {
  assert.deepEqual(decide([home, target]).failover, { lane: "target" });
  assert.equal(decide([home, target], { target: { personal: true } }).failover, null);
  assert.equal(decide([home, { ...target, provider: "codex" }]).failover, null);
  assert.equal(decide([home, target], { home: parseRunnerPolicy({ failover: { to: [] } }) }).failover, null);
});

test("disabled, stale, never-probed, degraded and exhausted targets are ineligible", () => {
  for (const patch of [{ manual_override: "disabled" }, { effective_enabled: false }, { signal_state: "stale" }, { signal_state: "never_probed" }, { status: "degraded" }, { status: "out_of_credit" }] as Partial<PolicyInput>[]) {
    assert.equal(decide([home, { ...target, ...patch }]).failover, null, JSON.stringify(patch));
  }
  assert.deepEqual(decide([home, { ...target, status: "down", manual_override: "enabled" }]).failover, { lane: "target" });
  assert.equal(decide([{ ...home, manual_override: "disabled" }, target]).failover, null);
  assert.equal(decide([{ ...home, status: "degraded" }, target]).failover, null);
});

test("account limits block but model limits do not; manual enable still wins", () => {
  const limit = { lane_id: "home", kind: "credits", scope: "account", model: null, state: "exhausted", used_percent: 100, resets_at: null, reason: null, source: "passive", observed_at: now.toISOString() } as const;
  assert.equal(decide([{ ...home, status: "up", limits: [limit] }, target]).runner_mode, "archived");
  assert.equal(decide([{ ...home, status: "up", limits: [{ ...limit, scope: "model", model: "one" }] }]).runner_mode, "enabled");
  assert.equal(decide([{ ...home, status: "up", limits: [limit], manual_override: "enabled" }]).runner_mode, "enabled");
  assert.equal(decide([home, { ...target, limits: [limit] }]).failover, null);
});

test("return-home requires continuous fresh health, resets on hold/staleness, and decisions retain timestamps", () => {
  const engine = new RunnerPolicy();
  const policies = { home: parseRunnerPolicy({ failover: { to: [], return_after_ms: 1000 } }) };
  const up = { ...home, status: "up" as const };
  const at = (ms: number, lane = up) => engine.decide([lane], policies, new Date(+now + ms)).get("home")!;
  const first = at(0);
  assert.equal(first.return_home, false);
  assert.equal(at(999).decided_at, first.decided_at);
  assert.equal(at(1000).return_home, true);
  assert.equal(at(1000).decided_at, new Date(+now + 1000).toISOString());
  assert.equal(at(1100, { ...up, signal_state: "stale" }).return_home, false);
  assert.equal(at(1200).return_home, false);
  assert.equal(at(2200).return_home, true);
  engine.decide([{ ...up, manual_override: "disabled" }], policies, new Date(+now + 2300));
  assert.equal(at(2400).return_home, false);
  assert.equal(new RunnerPolicy().decide([up], policies, new Date(+now + 5000)).get("home")!.return_home, false);
  assert.equal(decide([up]).return_home, false);
  assert.equal(decide([up], { home: parseRunnerPolicy({ failover: { to: [], return_after_ms: 0 } }) }).return_home, true);
});

test("config validates failover without silently broadening an invalid allow-list", () => {
  for (const raw of [{ failover: {} }, { failover: { to: [7] } }, { failover: { to: [], return_after_ms: -1 } }, { personal: "true" }, { failover: { to: [], return_home: "yes" } }]) assert.throws(() => parseRunnerPolicy(raw));
  const file = loadRunnerPolicies({ HEIMDALL_LANE_POLICY_PATH: "config/lane-policy.yaml" });
  assert.deepEqual(file["claude@ffevents"].failover?.to, []);
  assert.equal(file["claude@mathew.dostal"].personal, true);
  assert.throws(() => loadRunnerPolicies({ HEIMDALL_LANE_POLICY_PATH: "missing-policy.yaml" }));
  const declarations = loadLaneDeclarations({ HEIMDALL_LANES_JSON: JSON.stringify([{ lane_id: "home", provider: "claude", credential_ref: "TOKEN", failover: { to: ["target"] } }]) });
  assert.equal(declarations[0].failover?.return_home, true);
  const registry = new LaneRegistry(declarations, { resolve: () => null }, { policies: { home: { personal: true } } });
  assert.equal(registry.policies.home.personal, true);
  assert.deepEqual(registry.policies.home.failover?.to, [{ lane: "target" }]);
  registry.register({ lane_id: "late", provider: "claude", credential_ref: "TOKEN", personal: true });
  assert.equal(registry.policies.late.personal, true);
});


test("numbered lane policy overrides validate personal and failover fields", () => {
  const env = { HEIMDALL_LANE_1_ID: "home", HEIMDALL_LANE_1_PROVIDER: "claude", HEIMDALL_LANE_1_CREDENTIAL_REF: "TOKEN" };
  const [lane] = loadLaneDeclarations({ ...env, HEIMDALL_LANE_1_PERSONAL: "true", HEIMDALL_LANE_1_FAILOVER: '{"to":["target"],"return_home":false}' });
  assert.equal(lane.personal, true);
  assert.deepEqual(lane.failover, { to: [{ lane: "target" }], return_home: false });
  assert.throws(() => loadLaneDeclarations({ ...env, HEIMDALL_LANE_1_PERSONAL: "typo" }));
  assert.throws(() => loadLaneDeclarations({ ...env, HEIMDALL_LANE_1_FAILOVER: "" }));
});

test("return-home defaults to 60 seconds and explicit false stays sticky", () => {
  const engine = new RunnerPolicy();
  const lane = { ...home, status: "up" as const };
  const policies = { home: parseRunnerPolicy({ failover: { to: [] } }) };
  engine.decide([lane], policies, now);
  assert.equal(engine.decide([lane], policies, new Date(+now + 59_999)).get("home")!.return_home, false);
  assert.equal(engine.decide([lane], policies, new Date(+now + 60_000)).get("home")!.return_home, true);
  policies.home.failover!.return_home = false;
  assert.equal(engine.decide([lane], policies, new Date(+now + 120_000)).get("home")!.return_home, false);
});
