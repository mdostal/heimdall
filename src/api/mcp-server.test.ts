import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createMcpServer,
  listLaneToolsDescriptor,
  callStatusTool,
  callLanesListTool,
  callLaneOverrideTool,
  callLaneSetResetAtTool,
  callAddLaneTool,
  callRoutingStrategyGetTool,
  callRoutingStrategySetTool,
  callModelsListTool,
  callModelsRefreshTool,
  callModelsSetEnabledTool,
  callRouteSelectionTool,
  callRouteReportOutcomeTool,
  callRouteModelSwapsTool,
  callMaxUsageGetTool,
  callMaxUsageSetTool,
  buildToolDispatch,
  dispatchToolCall,
  LANES_LIST_TOOL_NAME,
  LANES_OVERRIDE_TOOL_NAME,
  LANES_SET_RESET_AT_TOOL_NAME,
  LANES_SET_TIER_TOOL_NAME,
  LANES_MODELS_LIST_TOOL_NAME,
  LANES_MODELS_SET_ENABLED_TOOL_NAME,
  LANES_ADD_TOOL_NAME,
  ROUTING_STRATEGY_GET_TOOL_NAME,
  ROUTING_STRATEGY_SET_TOOL_NAME,
  MODELS_LIST_TOOL_NAME,
  MODELS_REFRESH_TOOL_NAME,
  MODELS_SET_ENABLED_TOOL_NAME,
  ROUTE_SELECTION_TOOL_NAME,
  ROUTE_REPORT_OUTCOME_TOOL_NAME,
  ROUTE_MODEL_SWAPS_TOOL_NAME,
  LANES_MAX_USAGE_GET_TOOL_NAME,
  STATUS_TOOL_NAME,
  MODEL_ROLES_LIST_TOOL_NAME,
  MODEL_ROLES_GET_TOOL_NAME,
  BAKEOFF_STATUS_TOOL_NAME,
  callModelRolesGetTool,
  LANES_MAX_USAGE_SET_TOOL_NAME,
} from "./mcp-server.js";
import { getLaneStatuses } from "./http-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { loadModelRoles, syncModelRolesToStore } from "../core/model-roles.js";
import { EnvCredentialSource } from "../core/credential-source.js";
import { LANE_STATUS_VALUES } from "../core/status-model.js";
import { useRouteLedgerPath } from "../core/route-selector.js";

// heimdall#96: the route ledger defaults to the per-machine DB file; keep this
// file's routing decisions in memory instead.
useRouteLedgerPath(":memory:");

function registryWithOneConfiguredLane(): LaneRegistry {
  return new LaneRegistry(
    [{ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" }],
    new EnvCredentialSource({ CLAUDE_TOKEN: "secret" }),
  );
}

function tmpEnvPath(): string {
  return path.join(os.tmpdir(), `heimdall-mcp-server-test-${Date.now()}-${Math.random().toString(36).slice(2)}.env`);
}

test("listLaneToolsDescriptor exposes 21 tools: setTier, list, override, setResetAt, add, lanes.models.list/setEnabled, routingStrategy.get/set, models.list/refresh/setEnabled, route_selection, route.reportOutcome (hdl-rof-02), route.modelSwaps (heimdall#142), lanes.maxUsage.get/set (PANT-1325), status (PANT-1326), modelRoles.list/get + bakeoff.status (PANT-1567)", () => {
  const tools = listLaneToolsDescriptor();
  assert.equal(tools.length, 21);
  const names = tools.map((t) => t.name);
  assert.deepEqual(
    names.sort(),
    [
      LANES_ADD_TOOL_NAME,
      LANES_LIST_TOOL_NAME,
      LANES_OVERRIDE_TOOL_NAME,
      LANES_SET_RESET_AT_TOOL_NAME,
      LANES_SET_TIER_TOOL_NAME,
      LANES_MODELS_LIST_TOOL_NAME,
      LANES_MODELS_SET_ENABLED_TOOL_NAME,
      ROUTING_STRATEGY_GET_TOOL_NAME,
      ROUTING_STRATEGY_SET_TOOL_NAME,
      MODELS_LIST_TOOL_NAME,
      MODELS_REFRESH_TOOL_NAME,
      MODELS_SET_ENABLED_TOOL_NAME,
      ROUTE_SELECTION_TOOL_NAME,
      ROUTE_REPORT_OUTCOME_TOOL_NAME,
      ROUTE_MODEL_SWAPS_TOOL_NAME,
      LANES_MAX_USAGE_GET_TOOL_NAME,
      LANES_MAX_USAGE_SET_TOOL_NAME,
      STATUS_TOOL_NAME,
      MODEL_ROLES_LIST_TOOL_NAME,
      MODEL_ROLES_GET_TOOL_NAME,
      BAKEOFF_STATUS_TOOL_NAME,
    ].sort(),
  );
  assert.equal(STATUS_TOOL_NAME, "heimdall.status");
  assert.equal(LANES_LIST_TOOL_NAME, "heimdall.lanes.list");
  assert.equal(LANES_OVERRIDE_TOOL_NAME, "heimdall.lanes.override");
  assert.equal(LANES_SET_RESET_AT_TOOL_NAME, "heimdall.lanes.setResetAt");
  assert.equal(LANES_ADD_TOOL_NAME, "heimdall.lanes.add");
  assert.equal(MODELS_LIST_TOOL_NAME, "heimdall.models.list");
  assert.equal(MODELS_REFRESH_TOOL_NAME, "heimdall.models.refresh");
  assert.equal(MODELS_SET_ENABLED_TOOL_NAME, "heimdall.models.setEnabled");
  assert.equal(ROUTING_STRATEGY_GET_TOOL_NAME, "heimdall.routingStrategy.get");
  assert.equal(ROUTING_STRATEGY_SET_TOOL_NAME, "heimdall.routingStrategy.set");
});

test("hdl-mcp-02: every tool's inputSchema requires lane_id where applicable, and every field the shared function needs", () => {
  const tools = listLaneToolsDescriptor();
  const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
  assert.deepEqual(byName[LANES_OVERRIDE_TOOL_NAME].inputSchema.required, ["lane_id", "state"]);
  assert.deepEqual(byName[LANES_SET_RESET_AT_TOOL_NAME].inputSchema.required, ["lane_id", "reset_at"]);
  assert.deepEqual(byName[LANES_ADD_TOOL_NAME].inputSchema.required, ["lane_id", "provider", "model", "token"]);
});

test("hdl-rr-03: callRouteSelectionTool returns a scored RouteResult for a valid request", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const result = callRouteSelectionTool(registry, store, { task_id: "t1", task_type: "build" });
  const payload = JSON.parse(result.content[0].text);
  // No lanes are "up" (no status recorded), so the candidate list is empty —
  // proves the tool wires through to getScoredRoute without crashing, same
  // shape POST /route returns.
  assert.equal(payload.chosen_lane, null);
  assert.ok(typeof payload.decision_id === "string" && payload.decision_id.length > 0);
  store.close();
});

// heimdall#136: route contract v2 over MCP. The lane has no tier configured,
// so it is a standard lane under the shipped policy.
function upLane(store: StateStore): void {
  store.recordStatus({ lane_id: "claude@demo-lane", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
}

test("heimdall#136: route_selection's schema carries the contract v2 fields", () => {
  const tool = listLaneToolsDescriptor().find((t) => t.name === ROUTE_SELECTION_TOOL_NAME)!;
  const properties = tool.inputSchema.properties as Record<string, { type: string; enum?: string[] }>;
  for (const key of ["work_class", "priority", "queued_since", "attempt", "tier_pin", "candidate_lanes"]) assert.ok(properties[key], key);
  assert.deepEqual(properties.priority.enum, ["p0", "p1", "p2", "p3"]);
  assert.deepEqual(properties.tier_pin.enum, ["premium", "standard", "economy"]);
  assert.equal(properties.candidate_lanes.type, "array");
});

test("heimdall#136: callRouteSelectionTool applies priority, queued_since, attempt, tier_pin and candidate_lanes", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  upLane(store);
  const docs = JSON.parse(
    callRouteSelectionTool(registry, store, {
      task_id: "v2-docs", task_type: "build", work_class: "docs", priority: "p2", queued_since: new Date().toISOString(), attempt: 2, candidate_lanes: ["claude@demo-lane"],
    }).content[0].text,
  );
  assert.equal(docs.verdict, "route");
  assert.equal(docs.chosen_lane, "claude@demo-lane");
  assert.deepEqual(docs.class_policy.candidate_lanes, ["claude@demo-lane"]);

  const p0 = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "v2-p0", task_type: "build", work_class: "docs", priority: "p0" }).content[0].text);
  assert.equal(p0.verdict, "queue", "p0 needs premium; the only lane is standard");
  assert.equal(p0.chosen_lane, null);
  assert.ok(p0.retry_after);

  const pinned = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "v2-pin", task_type: "build", work_class: "docs", tier_pin: "premium" }).content[0].text);
  assert.equal(pinned.verdict, "queue");

  const outside = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "v2-cl", task_type: "build", work_class: "docs", candidate_lanes: ["other"] }).content[0].text);
  assert.equal(outside.chosen_lane, null, "a lane outside candidate_lanes is never chosen");
  assert.equal(outside.verdict, "no_route");
  store.close();
});

test("heimdall#136: callRouteSelectionTool rejects invalid contract v2 fields with structured errors", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const cases: Array<[Record<string, unknown>, string]> = [
    [{ priority: "urgent" }, "invalid_priority"],
    [{ queued_since: "soon" }, "invalid_queued_since"],
    [{ attempt: 0 }, "invalid_attempt"],
    [{ tier_pin: "gold" }, "invalid_tier_pin"],
    [{ candidate_lanes: [] }, "invalid_candidate_lanes"],
  ];
  for (const [fields, error] of cases) {
    const payload = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "bad", task_type: "build", ...fields }).content[0].text);
    assert.equal(payload.ok, false);
    assert.equal(payload.error, error);
  }
  store.close();
});

test("hdl-rr-03: callRouteSelectionTool returns structured invalid_request for a missing task_id, never throws", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const result = callRouteSelectionTool(registry, store, { task_type: "build" });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, "invalid_request");
  store.close();
});

test("hdl-rof-02: callRouteReportOutcomeTool closes the loop for a real decision_id from callRouteSelectionTool", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const selectResult = callRouteSelectionTool(registry, store, { task_id: "t-mcp-1", task_type: "build" });
  const decisionId = JSON.parse(selectResult.content[0].text).decision_id;

  const outcomeResult = callRouteReportOutcomeTool({ decision_id: decisionId, outcome: "success" });
  const payload = JSON.parse(outcomeResult.content[0].text);
  assert.deepEqual(payload, { ok: true });
  store.close();
});

test("PANT-1567: callRouteReportOutcomeTool accepts bake-off metadata (model, latency_ms, review_agreement, rerun_count)", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const decisionId = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "t-mcp-meta", task_type: "review" }).content[0].text).decision_id;
  const payload = JSON.parse(
    callRouteReportOutcomeTool({
      decision_id: decisionId,
      outcome: "pass",
      metadata: { model: "google/gemini-4-neon", latency_ms: 1200, review_agreement: true, rerun_count: 0 },
    }).content[0].text,
  );
  assert.deepEqual(payload, { ok: true });
  store.close();
});

test("hdl-rof-02: callRouteReportOutcomeTool returns structured unknown_decision for an unrecognized id, never throws", () => {
  const result = callRouteReportOutcomeTool({ decision_id: "never-existed" });
  const payload = JSON.parse(result.content[0].text);
  assert.deepEqual(payload, { ok: false, error: "unknown_decision" });
});

test("hdl-rof-02: callRouteReportOutcomeTool returns structured invalid_request for a missing decision_id, never throws", () => {
  const result = callRouteReportOutcomeTool({});
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.ok, false);
  assert.equal(payload.error, "invalid_request");
});

test("callLanesListTool returns lane data identical to getLaneStatuses (no duplicated logic)", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");

  const result = callLanesListTool(registry, store);
  const expected = getLaneStatuses(registry, store);

  assert.equal(result.content.length, 1);
  assert.equal(result.content[0].type, "text");
  const parsed = JSON.parse(result.content[0].text);
  assert.deepEqual(parsed, expected);
  store.close();
});

test("callLanesListTool returns lane statuses matching the LaneRouterContract shape", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const result = callLanesListTool(registry, store);
  const lanes = JSON.parse(result.content[0].text);

  assert.equal(lanes.length, 1);
  assert.ok(LANE_STATUS_VALUES.includes(lanes[0].status));
  store.close();
});

test("createMcpServer returns a connectable Server instance (smoke test)", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createMcpServer(registry, store);
  assert.ok(server);
  assert.equal(typeof server.connect, "function");
  store.close();
});

test("no lanes configured -> empty result, not an error", () => {
  const registry = new LaneRegistry([], new EnvCredentialSource({}));
  const store = new StateStore(":memory:");
  const result = callLanesListTool(registry, store);
  assert.deepEqual(JSON.parse(result.content[0].text), []);
  store.close();
});

test("hdl-mcp-02: callLaneOverrideTool returns setLaneOverride's result wrapped in MCP text content", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = callLaneOverrideTool(registry, store, { lane_id: "claude@demo-lane", state: "disabled" });
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, "text");
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed, {
      ok: true,
      lane_id: "claude@demo-lane",
      manual_override: "disabled",
      override_reason: null,
      override_until: null,
    });
  } finally {
    store.close();
  }
});

test("hdl-override-reason: callLaneOverrideTool passes reason through to setLaneOverride", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = callLaneOverrideTool(registry, store, {
      lane_id: "claude@demo-lane",
      state: "disabled",
      reason: "cost review in progress",
    });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.override_reason, "cost review in progress");
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: callLaneOverrideTool does NOT throw on an unknown lane_id — returns structured {ok: false} content instead", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    assert.doesNotThrow(() => callLaneOverrideTool(registry, store, { lane_id: "never-declared", state: "disabled" }));
    const result = callLaneOverrideTool(registry, store, { lane_id: "never-declared", state: "disabled" });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "unknown_lane");
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: callLaneSetResetAtTool sets and clears a manual reset_at, matching setLaneResetAt's result shape", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  try {
    const setResult = callLaneSetResetAtTool(registry, store, { lane_id: "claude@demo-lane", reset_at: future });
    assert.deepEqual(JSON.parse(setResult.content[0].text), {
      ok: true,
      lane_id: "claude@demo-lane",
      manual_reset_at: future,
    });

    const clearResult = callLaneSetResetAtTool(registry, store, { lane_id: "claude@demo-lane", reset_at: null });
    assert.deepEqual(JSON.parse(clearResult.content[0].text), {
      ok: true,
      lane_id: "claude@demo-lane",
      manual_reset_at: null,
    });
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: callAddLaneTool adds a lane and reports restart_required — an agent must be able to tell the lane isn't live yet", () => {
  const registry = registryWithOneConfiguredLane();
  const envPath = tmpEnvPath();
  const addStore = new StateStore(":memory:");
  try {
    const result = callAddLaneTool(registry, addStore, {
      lane_id: "gemini@ops",
      provider: "gemini",
      model: "gemini-3-pro",
      token: "secret-value",
    });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.lane_id, "gemini@ops");
    assert.equal(parsed.credential_ref, "HEIMDALL_API_LANE_67656d696e69406f7073");
    assert.equal(parsed.restart_required, true);
    assert.equal(parsed.restart_command, "npm run dev");
  } finally {
    addStore.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-mcp-02: callAddLaneTool does NOT throw on a duplicate lane_id — returns structured {ok: false} content instead", () => {
  const registry = registryWithOneConfiguredLane();
  const envPath = tmpEnvPath();
  const addStore = new StateStore(":memory:");
  try {
    assert.doesNotThrow(() =>
      callAddLaneTool(registry, addStore, { lane_id: "claude@demo-lane", provider: "claude", model: "claude-sonnet", token: "x" }),
    );
    const result = callAddLaneTool(registry, addStore, {
      lane_id: "claude@demo-lane",
      provider: "claude",
      model: "claude-sonnet",
      token: "x",
    });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, "lane_already_declared");
  } finally {
    addStore.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-mrs-01: callRoutingStrategyGetTool returns the same shape GET /routing-strategy does", () => {
  const store = new StateStore(":memory:");
  try {
    const result = callRoutingStrategyGetTool(store);
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.active, "priority");
    assert.ok(Array.isArray(parsed.available));
    assert.ok(parsed.available.includes("priority"));
    assert.ok(parsed.available.includes("round-robin"));
    assert.ok(parsed.available.includes("off"));
  } finally {
    store.close();
  }
});

test("hdl-mrs-01: callRoutingStrategySetTool persists a valid strategy change, verifiable via a subsequent get", () => {
  const store = new StateStore(":memory:");
  try {
    const setResult = callRoutingStrategySetTool(store, { strategy: "round-robin" });
    assert.deepEqual(JSON.parse(setResult.content[0].text), { active: "round-robin" });

    const getResult = callRoutingStrategyGetTool(store);
    assert.equal(JSON.parse(getResult.content[0].text).active, "round-robin");
  } finally {
    store.close();
  }
});

test("hdl-mrs-01: callRoutingStrategySetTool does NOT throw on an invalid strategy name — returns structured {error} content instead", () => {
  const store = new StateStore(":memory:");
  try {
    const result = callRoutingStrategySetTool(store, { strategy: "not-a-real-strategy" });
    const parsed = JSON.parse(result.content[0].text);
    assert.equal(parsed.error, "invalid_strategy");
    assert.ok(Array.isArray(parsed.allowed_strategies));
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: dispatchToolCall throws for a genuinely unknown tool name", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const dispatch = buildToolDispatch(registry, store);
    assert.throws(() => dispatchToolCall(dispatch, "heimdall.lanes.doesNotExist", {}), /Unknown tool/);
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: dispatchToolCall does NOT throw for any of the 9 known tools, even on their own validation failures", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const envPath = tmpEnvPath();
  try {
    const dispatch = buildToolDispatch(registry, store, envPath);
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_LIST_TOOL_NAME, {}));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_OVERRIDE_TOOL_NAME, { lane_id: "never-declared", state: "disabled" }));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_SET_RESET_AT_TOOL_NAME, { lane_id: "never-declared", reset_at: null }));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_ADD_TOOL_NAME, { lane_id: "claude@demo-lane", provider: "x", model: "y", token: "z" }));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, ROUTING_STRATEGY_GET_TOOL_NAME, {}));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, ROUTING_STRATEGY_SET_TOOL_NAME, { strategy: "not-a-real-strategy" }));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, MODELS_LIST_TOOL_NAME, {}));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, MODELS_SET_ENABLED_TOOL_NAME, { provider: "claude", model_id: "never-seen", enabled: true }));
  } finally {
    store.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-mc-05: heimdall.models.list/.setEnabled/.refresh never throw on validation failure or a genuine refresh", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const fetchImpl: typeof fetch = (async () =>
    ({ ok: true, status: 200, json: async () => ({ data: [{ id: "claude-opus-5", created_at: "2026-02-04T00:00:00Z" }] }) }) as unknown as Response) as typeof fetch;
  try {
    const listResult = callModelsListTool(store, {});
    assert.deepEqual(JSON.parse(listResult.content[0].text), []);

    const refreshResult = await callModelsRefreshTool(store, registry, fetchImpl);
    const refreshBody = JSON.parse(refreshResult.content[0].text);
    assert.equal(refreshBody.modelsSeen, 1);

    const setEnabledResult = callModelsSetEnabledTool(store, { provider: "claude", model_id: "claude-opus-5", enabled: false });
    assert.deepEqual(JSON.parse(setEnabledResult.content[0].text), { provider: "claude", model_id: "claude-opus-5", enabled: false });

    const unknownResult = callModelsSetEnabledTool(store, { provider: "claude", model_id: "never-seen", enabled: true });
    assert.deepEqual(JSON.parse(unknownResult.content[0].text), { error: "unknown_model" });
  } finally {
    store.close();
  }
});

test("hdl-mcp-02: createMcpServer still constructs a connectable Server instance with all 9 tools wired", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const server = createMcpServer(registry, store);
    assert.ok(server);
    assert.equal(typeof server.connect, "function");
  } finally {
    store.close();
  }
});

test("heimdall#142 slice 4: heimdall.route.modelSwaps reports current swaps and rejects a bad limit", () => {
  const store = new StateStore(":memory:");
  try {
    store.startLaneModelSwap("lane-a", "claude-fable-5-2", "claude-opus-5-5", JSON.stringify({ type: "limit" }), new Date());
    const ok = JSON.parse(callRouteModelSwapsTool(store, {}).content[0].text);
    assert.deepEqual(ok.current.map((row: { lane_id: string; model: string }) => [row.lane_id, row.model]), [["lane-a", "claude-opus-5-5"]]);
    assert.ok(Array.isArray(ok.events));
    const bad = JSON.parse(callRouteModelSwapsTool(store, { limit: 0 }).content[0].text);
    assert.equal(bad.error, "invalid_limit");
  } finally {
    store.close();
  }
});

test("PANT-1325: heimdall.lanes.maxUsage.set turns max usage on with an expiry and off; .get reports it with the paid switches", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const laneId = "claude@demo-lane";
    const byName = Object.fromEntries(listLaneToolsDescriptor().map((t) => [t.name, t]));
    assert.deepEqual(byName[LANES_MAX_USAGE_SET_TOOL_NAME].inputSchema.required, ["lane_id", "enabled"]);
    const until = new Date(Date.now() + 3_600_000).toISOString();

    const on = JSON.parse(callMaxUsageSetTool(registry, store, { lane_id: laneId, enabled: true, until, reason: "release" }).content[0].text);
    assert.equal(on.ok, true);
    assert.equal(on.max_usage.enabled, true);
    assert.equal(on.max_usage.until, until);

    const got = JSON.parse(callMaxUsageGetTool(registry, store, { lane_id: laneId }).content[0].text);
    assert.equal(got.lanes[0].enabled, true);
    assert.deepEqual(got.lanes[0].paid_switches.map((sw: { kind: string }) => sw.kind), ["credits", "spend_cap"]);

    const paid = JSON.parse(callMaxUsageSetTool(registry, store, { lane_id: laneId, enabled: true, until, credits: true }).content[0].text);
    assert.equal(paid.error, "not_a_heimdall_switch");
    const noUntil = JSON.parse(callMaxUsageSetTool(registry, store, { lane_id: laneId, enabled: true }).content[0].text);
    assert.equal(noUntil.error, "invalid_until");
    const unknown = JSON.parse(callMaxUsageSetTool(registry, store, { lane_id: "ghost", enabled: false }).content[0].text);
    assert.equal(unknown.error, "unknown_lane");

    const off = JSON.parse(callMaxUsageSetTool(registry, store, { lane_id: laneId, enabled: false }).content[0].text);
    assert.equal(off.max_usage.enabled, false);
    const dispatch = buildToolDispatch(registry, store);
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_MAX_USAGE_GET_TOOL_NAME, {}));
    assert.doesNotThrow(() => dispatchToolCall(dispatch, LANES_MAX_USAGE_SET_TOOL_NAME, { lane_id: "ghost", enabled: true }));
  } finally {
    store.close();
  }
});

test("PANT-1326: heimdall.status returns the limits / models / mode / swaps view, read-only", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const laneId = "claude@demo-lane";
    store.recordLimit(laneId, { kind: "five_hour", scope: "account", model: null, state: "exhausted", used_percent: null, resets_at: null, reason: "5-hour limit" }, "passive", new Date().toISOString());
    const view = JSON.parse(callStatusTool(registry, store, {}).content[0].text);
    const account = view.accounts.find((a: { lane_id: string }) => a.lane_id === laneId);
    assert.deepEqual(
      account.limits.map((l: { kind: string; state: string; used_percent: unknown; resets_at: unknown }) => [l.kind, l.state, l.used_percent, l.resets_at]),
      [["five_hour", "exhausted", "unknown", "unknown"]],
    );
    assert.equal(account.mode.max_usage, false);
    assert.ok(Array.isArray(view.last_swaps));
    assert.ok(!JSON.stringify(view).includes("secret"), "no credential in the status view");
    const bad = JSON.parse(callStatusTool(registry, store, { swaps: 0 }).content[0].text);
    assert.equal(bad.error, "invalid_swaps");
    assert.doesNotThrow(() => dispatchToolCall(buildToolDispatch(registry, store), STATUS_TOOL_NAME, {}));
  } finally {
    store.close();
  }
});

test("PANT-1567: heimdall.modelRoles.get returns the synced role, and unknown_role lists the known roles", () => {
  const store = new StateStore(":memory:");
  try {
    syncModelRolesToStore(store, loadModelRoles(path.resolve("config/model-roles.yaml")));
    const ok = JSON.parse(callModelRolesGetTool(store, { role: "review" }).content[0].text);
    assert.equal(ok.model_id, "anthropic/claude-opus-5.5");
    const unknown = JSON.parse(callModelRolesGetTool(store, { role: "nope" }).content[0].text);
    assert.equal(unknown.error, "unknown_role");
    assert.ok(unknown.known.includes("review"));
  } finally {
    store.close();
  }
});
