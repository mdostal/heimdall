import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentFailoverConfigError,
  FailoverTransitionLog,
  loadAgentFailoverConfig,
  parseAgentFailoverConfig,
  planAgentFailover,
} from "./agent-failover.js";
import { LaneRegistry } from "./lane-registry.js";
import { EnvCredentialSource } from "./credential-source.js";
import { StateStore } from "./state-store.js";
import type { LaneStatusValue } from "./status-model.js";

// The heimdall#141 incident: the API lane ran out of credit, and the agent
// should have moved to the subscription lane.
const API = "claude-api@second";
const SUB = "claude@subscription";
const SONNET = "claude@sonnet-only";

function registry(): LaneRegistry {
  return new LaneRegistry(
    [
      { lane_id: API, provider: "claude", credential_ref: "API_KEY", models: [{ id: "claude-opus-5-5", tier: "premium" }] },
      { lane_id: SUB, provider: "claude", credential_ref: "SUB_TOKEN", models: [{ id: "claude-opus-5-5", tier: "premium" }] },
      { lane_id: SONNET, provider: "claude", credential_ref: "SONNET_KEY", models: [{ id: "claude-sonnet-5-5", tier: "standard" }] },
    ],
    new EnvCredentialSource({ API_KEY: "k", SUB_TOKEN: "t", SONNET_KEY: "s" }),
  );
}

const CONFIG = parseAgentFailoverConfig({
  lane_env: {
    [API]: { CLAUDE_CONFIG_DIR: "/home/node/.claude-api-2" },
    [SUB]: { CLAUDE_CONFIG_DIR: "/home/node/.claude" },
    [SONNET]: { CLAUDE_CONFIG_DIR: "/home/node/.claude-sonnet" },
  },
  agents: [{ agent_id: "agent-1", name: "flayr-build-claude-api-2", lanes: [API, SONNET, SUB] }],
});

function record(store: StateStore, laneId: string, status: LaneStatusValue, errorCode: "billing_error" | null = null): void {
  store.recordStatus({ lane_id: laneId, status, reset_at: null, reason: null, error_code: errorCode, signal_source: "active_probe", observed_at: new Date().toISOString() });
}

test("PANT-2954: an up preferred lane keeps the agent on it", () => {
  const store = new StateStore(":memory:");
  record(store, API, "up");
  record(store, SUB, "up");
  const [plan] = planAgentFailover(CONFIG, registry(), store, null);
  assert.equal(plan.assigned_lane, API);
  assert.equal(plan.failed_over, false);
  assert.deepEqual(plan.env, { CLAUDE_CONFIG_DIR: "/home/node/.claude-api-2" });
});

test("PANT-2954: an out_of_credit preferred lane fails over to the next premium lane, skipping one below the floor", () => {
  const store = new StateStore(":memory:");
  record(store, API, "out_of_credit", "billing_error");
  record(store, SONNET, "up");
  record(store, SUB, "up");
  const [plan] = planAgentFailover(CONFIG, registry(), store, null);
  assert.equal(plan.assigned_lane, SUB);
  assert.equal(plan.failed_over, true);
  assert.deepEqual(plan.env, { CLAUDE_CONFIG_DIR: "/home/node/.claude" });
  assert.match(plan.reason, /out_of_credit \(billing_error\)/);
  const sonnet = plan.candidates.find((candidate) => candidate.lane_id === SONNET);
  assert.equal(sonnet?.eligible, false);
  assert.match(sonnet?.reason ?? "", /standard is below the agent's premium floor/);
});

test("PANT-2954: swap-back: once the preferred lane is up again the plan returns to it", () => {
  const store = new StateStore(":memory:");
  record(store, API, "out_of_credit", "billing_error");
  record(store, SUB, "up");
  const lines: string[] = [];
  const log = new FailoverTransitionLog((line) => lines.push(line));
  log.observe(planAgentFailover(CONFIG, registry(), store, null));
  record(store, API, "up");
  const plans = planAgentFailover(CONFIG, registry(), store, null);
  log.observe(plans);
  assert.equal(plans[0].assigned_lane, API);
  assert.deepEqual(lines, [`agent-failover: flayr-build-claude-api-2 back to preferred lane ${API} (was ${SUB})`]);
});

test("PANT-2954: a fallback with no configured level is never assumed premium", () => {
  const store = new StateStore(":memory:");
  const reg = new LaneRegistry(
    [
      { lane_id: API, provider: "claude", credential_ref: "API_KEY", models: [{ id: "claude-opus-5-5", tier: "premium" }] },
      { lane_id: SUB, provider: "claude", credential_ref: "SUB_TOKEN" },
    ],
    new EnvCredentialSource({ API_KEY: "k", SUB_TOKEN: "t" }),
  );
  record(store, API, "out_of_credit", "billing_error");
  record(store, SUB, "up");
  const config = parseAgentFailoverConfig({ lane_env: { [API]: {}, [SUB]: {} }, agents: [{ agent_id: "a", lanes: [API, SUB] }] });
  const [unbound] = planAgentFailover(config, reg, store, null);
  assert.equal(unbound.held, true);
  assert.equal(unbound.assigned_lane, API);
  // A policy lane binding puts it at premium.
  const [bound] = planAgentFailover(config, reg, store, { models: {}, lanes: { [SUB]: "premium" }, work_classes: {} });
  assert.equal(bound.assigned_lane, SUB);
});

test("PANT-2954: an operator-disabled lane is skipped and an operator-enabled one is taken", () => {
  const store = new StateStore(":memory:");
  record(store, API, "up");
  record(store, SUB, "down");
  store.setManualOverride(API, "disabled", "test");
  store.setManualOverride(SUB, "enabled", "test");
  const [plan] = planAgentFailover(CONFIG, registry(), store, null);
  assert.equal(plan.assigned_lane, SUB);
});

test("PANT-2954: config validation rejects a lane with no env and an env key that looks like a credential", () => {
  assert.throws(
    () => parseAgentFailoverConfig({ lane_env: {}, agents: [{ agent_id: "a", lanes: [API] }] }),
    AgentFailoverConfigError,
  );
  assert.throws(
    () => parseAgentFailoverConfig({ lane_env: { [API]: { ANTHROPIC_API_KEY: "sk-ant-x" } }, agents: [] }),
    /looks like a credential/,
  );
  assert.equal(loadAgentFailoverConfig({}), null);
  assert.equal(loadAgentFailoverConfig({ HEIMDALL_AGENT_FAILOVER_JSON: JSON.stringify({ agents: [] }) })?.agents.length, 0);
});
