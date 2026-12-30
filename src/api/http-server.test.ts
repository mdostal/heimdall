import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildLaneRegistry,
  createHttpServer,
  getLaneStatuses,
  setLaneOverride,
  setLaneResetAt,
  setLaneHeadroom,
  setLaneCostTier,
  addLane,
  setBackoffPolicy,
  setBackoffPolicyOverride,
  pushLaneStatus,
  getAgentFailover,
  MAX_REQUEST_BODY_BYTES,
  endEventStreams,
} from "./http-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { modelFamily } from "../core/model-catalog.js";
import { loadModelRoles, syncModelRolesToStore } from "../core/model-roles.js";
import { StateStore } from "../core/state-store.js";
import { EnvCredentialSource } from "../core/credential-source.js";
import { LANE_STATUS_VALUES, SIGNAL_SOURCES } from "../core/status-model.js";
import { LanePipeline, claudeAdapters } from "../core/lane-pipeline.js";
import { RotationController, ProviderScopedLaneRegistry } from "../core/rotation-controller.js";
import { InProcessScheduler } from "../core/scheduler/in-process-scheduler.js";
import type { Lane } from "../core/lane-registry.js";
import type { ArgusEmitter } from "../core/telemetry/argus-client.js";
import type { LaneAgentResolver } from "../core/actuation/lane-agent-resolver.js";
import { useRouteLedgerPath, useRoutePolicyPath } from "../core/route-selector.js";
import { TEST_OPERATOR_TOKEN, useTestOperatorToken } from "../../test/helpers/operator-token.js";

// PANT-2108: write routes need the operator token; these tests send a valid one.
useTestOperatorToken();

// heimdall#96: the route ledger defaults to the per-machine DB file; keep this
// file's routing decisions in memory instead.
useRouteLedgerPath(":memory:");

/** Never the real repo .env — every POST /lanes test uses one of these, cleaned up after. */
function tmpEnvPath(): string {
  return path.join(os.tmpdir(), `heimdall-http-server-test-${Date.now()}-${Math.random().toString(36).slice(2)}.env`);
}

function registryWithOneConfiguredLane(model?: string): LaneRegistry {
  const env = { CLAUDE_TOKEN: "secret" };
  return new LaneRegistry(
    [{ lane_id: "claude@demo-lane", provider: "claude", model, credential_ref: "CLAUDE_TOKEN" }],
    new EnvCredentialSource(env),
  );
}

function registryWithRouteLanes(): LaneRegistry {
  return new LaneRegistry(
    [
      {
        lane_id: "claude@demo-lane",
        provider: "claude",
        model: "claude-sonnet",
        credential_ref: "CLAUDE_TOKEN",
      },
      {
        lane_id: "codex",
        provider: "codex",
        model: "gpt-codex",
        credential_ref: "CODEX_TOKEN",
      },
      {
        lane_id: "kimi",
        provider: "kimi",
        model: "kimi-k3",
        credential_ref: "KIMI_TOKEN",
      },
    ],
    new EnvCredentialSource({
      CLAUDE_TOKEN: "secret-claude",
      CODEX_TOKEN: "secret-codex",
      KIMI_TOKEN: "secret-kimi",
    }),
  );
}

test("getLaneStatuses returns entries matching the LaneRouterContract shape", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const lanes = getLaneStatuses(registry, store);

  assert.ok(Array.isArray(lanes));
  assert.equal(lanes.length, 1);
  for (const lane of lanes) {
    assert.equal(typeof lane.lane_id, "string");
    assert.equal(typeof lane.provider, "string");
    assert.ok(LANE_STATUS_VALUES.includes(lane.status), `unexpected status: ${lane.status}`);
    assert.ok(lane.reset_at === null || typeof lane.reset_at === "string");
    assert.ok(lane.reason === null || typeof lane.reason === "string");
    assert.equal(typeof lane.last_updated, "string");
    assert.ok(
      SIGNAL_SOURCES.includes(lane.signal_source),
      `unexpected signal_source: ${lane.signal_source}`,
    );
  }
  store.close();
});

test("PANT-823: getLaneStatuses reports signal_state + last_probed_at, never_probed -> fresh -> stale, status unchanged", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const now = new Date("2026-09-28T12:00:00.000Z");

  const [neverProbed] = getLaneStatuses(registry, store, undefined, now);
  assert.equal(neverProbed.status, "down"); // REQ-07 fallback, still reported
  assert.equal(neverProbed.signal_state, "never_probed");
  assert.equal(neverProbed.last_probed_at, null);

  store.recordStatus({ lane_id: "claude@demo-lane", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: now.toISOString() });
  const [fresh] = getLaneStatuses(registry, store, undefined, now);
  assert.equal(fresh.status, "up");
  assert.equal(fresh.signal_state, "fresh");
  assert.equal(fresh.last_probed_at, now.toISOString());

  const [stale] = getLaneStatuses(registry, store, undefined, new Date(now.getTime() + 3 * 60 * 60_000));
  assert.equal(stale.status, "up");
  assert.equal(stale.signal_state, "stale");
  assert.equal(stale.last_probed_at, now.toISOString());
  store.close();
});

test("hdl-msh-02: getLaneStatuses always includes multica_agent_ids, [] when unmapped, populated when a resolver has a mapping", () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  const resolver: LaneAgentResolver = {
    resolve: (laneId) => (laneId === "claude@demo-lane" ? ["agent-a", "agent-b"] : []),
  };

  const lanes = getLaneStatuses(registry, store, resolver);
  const claudeLane = lanes.find((l) => l.lane_id === "claude@demo-lane");
  const codexLane = lanes.find((l) => l.lane_id === "codex");

  assert.deepEqual(claudeLane?.multica_agent_ids, ["agent-a", "agent-b"]);
  assert.deepEqual(codexLane?.multica_agent_ids, []);

  // No resolver at all — every lane still gets the field, always [].
  const lanesNoResolver = getLaneStatuses(registry, store);
  for (const lane of lanesNoResolver) {
    assert.deepEqual(lane.multica_agent_ids, []);
  }
  store.close();
});

test("hdl-msh-02: GET /lanes exposes multica_agent_ids end-to-end through createHttpServer's resolver param", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const resolver: LaneAgentResolver = { resolve: () => ["real-multica-agent-id"] };
  const server = createHttpServer(registry, store, undefined, undefined, undefined, undefined, resolver);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const body = await res.json();
    assert.deepEqual(body[0].multica_agent_ids, ["real-multica-agent-id"]);
  } finally {
    server.close();
    store.close();
  }
});

test("GET /lanes returns 200 with JSON matching getLaneStatuses", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    const body = await res.json();
    assert.deepEqual(body, getLaneStatuses(registry, store));
  } finally {
    server.close();
    store.close();
  }
});

test("GET /lanes reflects a status persisted by the Claude signal pipeline (lhs-03f end-to-end)", async () => {
  const registry = registryWithOneConfiguredLane("claude-test-model");
  const store = new StateStore(":memory:");
  const lane = registry.get("claude@demo-lane");
  assert.ok(lane);

  const pipeline = new LanePipeline(
    store,
    {
      now: () => "2026-07-25T12:00:00.000Z",
      lastPassiveResponse: () => null,
      fetchImpl: (async (url: unknown) => {
        if (typeof url === "string" && url.includes("status.claude.com")) {
          return { ok: true, status: 200, json: async () => ({ components: [] }) } as Response;
        }
        return { ok: true, status: 200, headers: { get: () => null } } as unknown as Response;
      }) as typeof fetch,
    },
    claudeAdapters(),
  );
  await pipeline.refresh(lane!);

  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const body = await res.json();
    assert.equal(body[0].status, "up");
    assert.equal(body[0].signal_source, "active_probe");
  } finally {
    server.close();
    store.close();
  }
});

test("POST /lanes/:laneId/refresh returns 501 when no refresh function is wired", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store); // no refreshLane
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/refresh`, {
      method: "POST",
    });
    assert.equal(res.status, 501);
  } finally {
    server.close();
    store.close();
  }
});

test("POST /lanes/:laneId/refresh triggers the wired refresh function and returns 200", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  let refreshedLaneId: string | null = null;
  const server = createHttpServer(registry, store, async (laneId) => {
    refreshedLaneId = laneId;
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(
      `http://localhost:${port}/lanes/${encodeURIComponent("claude@demo-lane")}/refresh`,
      { method: "POST" },
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.lane_id, "claude@demo-lane");
    assert.equal(refreshedLaneId, "claude@demo-lane");
  } finally {
    server.close();
    store.close();
  }
});

test("POST /lanes/:laneId/refresh returns 404 for an unknown lane", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store, async () => {});
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/never-declared/refresh`, {
      method: "POST",
    });
    assert.equal(res.status, 404);
  } finally {
    server.close();
    store.close();
  }
});

test("POST /lanes/:laneId/refresh returns 500 if the refresh function rejects", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store, async () => {
    throw new Error("provider unreachable");
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(
      `http://localhost:${port}/lanes/${encodeURIComponent("claude@demo-lane")}/refresh`,
      { method: "POST" },
    );
    assert.equal(res.status, 500);
  } finally {
    server.close();
    store.close();
  }
});

test("GET /available-route returns an up lane with headroom and a token ref for the task type", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: "claude@demo-lane",
    provider: "claude",
    credential_ref: "CLAUDE_TOKEN",
  });
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.upsertLane({ lane_id: "kimi", provider: "kimi", credential_ref: "KIMI_TOKEN" });
  store.recordStatus({
    lane_id: "claude@demo-lane",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  store.recordStatus({
    lane_id: "codex",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  store.recordStatus({
    lane_id: "kimi",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, {
      runtime: "codex",
      model: "gpt-codex",
      "token-ref": "CODEX_TOKEN",
      lane_id: "codex",
      task_type: "build",
      headroom: true,
      model_substituted: false, // hdl-mcr-01 — no model_catalog data for this test's provider, so byte-identical to pre-epic behavior
    });
    assert.equal(JSON.stringify(body).includes("secret-codex"), false);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-02: GET /available-route records a model_substitution telemetry event when the declared model is disabled", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.recordStatus({ lane_id: "codex", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: "2026-08-05T16:00:00.000Z" });
  store.upsertModelSeen({ provider: "codex", model_id: "gpt-codex", default_enabled: false, provider_created_at: "2024-01-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });
  store.upsertModelSeen({ provider: "codex", model_id: "gpt-codex-newer", default_enabled: true, provider_created_at: "2026-06-01T00:00:00Z", seen_at: "2026-08-14T00:00:00Z" });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    const body = await res.json();
    assert.equal(body.model_substituted, true);
    assert.equal(body.model, "gpt-codex-newer");

    const counts = store.getTelemetryEventCounts("model_substitution");
    assert.equal(counts.length, 1);
    assert.equal(counts[0].labels.declaredModel, "gpt-codex");
    assert.equal(counts[0].labels.effectiveModel, "gpt-codex-newer");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-02: GET /available-route does NOT record a model_substitution event when the declared model is used as-is", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.recordStatus({ lane_id: "codex", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: "2026-08-05T16:00:00.000Z" });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    const body = await res.json();
    assert.equal(body.model_substituted, false);
    assert.deepEqual(store.getTelemetryEventCounts("model_substitution"), []);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-01: GET /available-route skips a lane whose manual_override is 'disabled', even though its sensed status is 'up'", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" });
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.upsertLane({ lane_id: "kimi", provider: "kimi", credential_ref: "KIMI_TOKEN" });
  for (const laneId of ["claude@demo-lane", "codex", "kimi"]) {
    store.recordStatus({
      lane_id: laneId,
      status: "up",
      reset_at: null,
      reason: null,
      signal_source: "active_probe",
      observed_at: "2026-08-05T16:00:00.000Z",
    });
  }
  // codex would normally win task-type=build (RUNTIME_PRIORITY.build[0]) —
  // disable it via override and confirm routing goes to claude instead.
  store.setManualOverride("codex", "disabled");

  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.lane_id, "claude@demo-lane", "codex must be skipped despite sensed status 'up' — override 'disabled' wins");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-01: GET /available-route includes a lane whose manual_override is 'enabled', even though its sensed status is 'down'", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.recordStatus({
    lane_id: "codex",
    status: "down",
    reset_at: null,
    reason: "provider outage",
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  store.setManualOverride("codex", "enabled");

  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.lane_id, "codex", "override 'enabled' must win over sensed status 'down'");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-01: GET /available-route with manual_override unset (null) is unaffected — a down lane is still excluded", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.recordStatus({
    lane_id: "codex",
    status: "down",
    reset_at: null,
    reason: "provider outage",
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  // no setManualOverride call — stays null

  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 404);
  } finally {
    server.close();
    store.close();
  }
});

test("GET /available-route skips lanes without headroom or a resolved token", async () => {
  const registry = new LaneRegistry(
    [
      {
        lane_id: "codex",
        provider: "codex",
        model: "gpt-codex",
        credential_ref: "CODEX_TOKEN",
      },
      {
        lane_id: "claude@demo-lane",
        provider: "claude",
        model: "claude-sonnet",
        credential_ref: "CLAUDE_TOKEN",
      },
      {
        lane_id: "gemini",
        provider: "gemini",
        model: "gemini-pro",
        credential_ref: "MISSING_TOKEN",
      },
    ],
    new EnvCredentialSource({
      CODEX_TOKEN: "secret-codex",
      CLAUDE_TOKEN: "secret-claude",
    }),
  );
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  store.upsertLane({
    lane_id: "claude@demo-lane",
    provider: "claude",
    credential_ref: "CLAUDE_TOKEN",
  });
  store.upsertLane({ lane_id: "gemini", provider: "gemini", credential_ref: "MISSING_TOKEN" });
  store.recordStatus({
    lane_id: "codex",
    status: "out_of_credit",
    reset_at: "2026-08-06T00:00:00.000Z",
    reason: "weekly cap reached",
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  store.recordStatus({
    lane_id: "claude@demo-lane",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  store.recordStatus({
    lane_id: "gemini",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.runtime, "claude");
    assert.equal(body["token-ref"], "CLAUDE_TOKEN");
  } finally {
    server.close();
    store.close();
  }
});

test("GET /available-route returns 400 for an invalid task type", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=ops`);
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_task_type");
    assert.deepEqual(body.allowed_task_types, ["planning", "build", "review"]);
  } finally {
    server.close();
    store.close();
  }
});

test("GET /available-route returns 404 when no usable lane has headroom and a valid token", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({
    lane_id: "claude@demo-lane",
    provider: "claude",
    credential_ref: "CLAUDE_TOKEN",
  });
  store.recordStatus({
    lane_id: "claude@demo-lane",
    status: "down",
    reset_at: null,
    reason: "runtime unavailable",
    signal_source: "active_probe",
    observed_at: "2026-08-05T16:00:00.000Z",
  });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=planning`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.deepEqual(body, { error: "no_available_route", task_type: "planning" });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: GET /theme defaults to 'mission-control' active with all 4 themes listed", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/theme`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.active, "mission-control");
    assert.deepEqual(body.available.sort(), ["harbor-watch", "mission-control", "system", "terminal"]);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: POST /theme sets the active theme, GET /theme and GET / (data-theme attribute) both reflect it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/theme`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "terminal" }),
    });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json()).active, "terminal");

    const getRes = await fetch(`http://localhost:${port}/theme`);
    assert.equal((await getRes.json()).active, "terminal");

    const pageRes = await fetch(`http://localhost:${port}/`);
    const body = await pageRes.text();
    assert.match(body, /<html lang="en" data-theme="terminal">/, "the server-rendered page must set data-theme so the correct theme paints on first load, not just after client JS runs");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: POST /theme with an unrecognized name returns 400 and does NOT change the active theme", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/theme`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "not-a-real-theme" }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "invalid_theme");

    const getRes = await fetch(`http://localhost:${port}/theme`);
    assert.equal((await getRes.json()).active, "mission-control", "an invalid POST must not change the persisted setting");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: GET / does not set a data-theme attribute for the default mission-control theme", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /<html lang="en">/, "Mission Control needs no data-theme attribute -- the bare :root CSS already IS Mission Control");
    assert.doesNotMatch(
      body,
      /<html lang="en" data-theme=/,
      "the <html> tag itself must not carry data-theme for the default theme (CSS legitimately contains data-theme= as selector text for the other two themes' blocks, so this must check the tag specifically, not the whole document)",
    );
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-desktop-icon-settings: GET /desktop-icon defaults to 'watchtower' active with all 3 icons listed", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/desktop-icon`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.active, "watchtower");
    assert.deepEqual(body.available.sort(), ["routing-lanes", "signal-horn", "watchtower"]);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-icon-reconciliation: GET /desktop-icon/:name/thumbnail.png serves a real PNG for each valid icon", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    for (const name of ["watchtower", "routing-lanes", "signal-horn"]) {
      const res = await fetch(`http://localhost:${port}/desktop-icon/${name}/thumbnail.png`);
      assert.equal(res.status, 200, `${name} thumbnail should exist`);
      assert.equal(res.headers.get("content-type"), "image/png");
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.length > 100, `${name} thumbnail should be a real, non-trivial PNG`);
      // PNG magic bytes
      assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    }
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-icon-reconciliation: GET /desktop-icon/:name/thumbnail.png rejects an unrecognized or path-traversal name", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const badName = await fetch(`http://localhost:${port}/desktop-icon/not-a-real-icon/thumbnail.png`);
    assert.equal(badName.status, 404);
    assert.equal((await badName.json()).error, "unknown_icon");

    const traversal = await fetch(`http://localhost:${port}/desktop-icon/..%2F..%2F..%2Fetc%2Fpasswd/thumbnail.png`);
    assert.equal(traversal.status, 404, "must never resolve an arbitrary caller-supplied path");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-icon-reconciliation: GET / (dashboard) icon picker uses real thumbnail images, not emoji placeholders", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /icon-thumb/, "must render an <img class=\"icon-thumb\"> per option");
    assert.match(body, /\/desktop-icon\/" \+ escapeHtml\(name\) \+\s*"\/thumbnail\.png/, "must load each thumbnail from the real per-icon route");
    assert.doesNotMatch(body, /ICON_GLYPHS/, "the emoji-placeholder table must be gone, not just unused");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-desktop-icon-settings: POST /desktop-icon sets the preference, invalid values are rejected without changing it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/desktop-icon`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ icon: "signal-horn" }),
    });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json()).active, "signal-horn");

    const badRes = await fetch(`http://localhost:${port}/desktop-icon`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ icon: "not-a-real-icon" }),
    });
    assert.equal(badRes.status, 400);
    assert.equal((await badRes.json()).error, "invalid_icon");

    const getRes = await fetch(`http://localhost:${port}/desktop-icon`);
    assert.equal((await getRes.json()).active, "signal-horn", "the invalid POST must not have changed the persisted setting");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: GET / (dashboard) includes a Settings panel with theme and icon pickers", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="theme-picker"/);
    assert.match(body, /fetch\("\/theme"\)/, "theme picker must load from GET /theme");
    assert.match(body, /id="icon-picker"/);
    assert.match(body, /fetch\("\/desktop-icon"\)/, "icon picker must load from GET /desktop-icon");
    assert.match(body, /cargo tauri build/, "must be honest that the Dock icon needs a rebuild, not silently imply a full live swap");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ao-07: GET /agent-onboarding-dismissed defaults to false", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/agent-onboarding-dismissed`);
    assert.equal(res.status, 200);
    assert.equal((await res.json()).dismissed, false);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ao-07: POST /agent-onboarding-dismissed persists true, GET reflects it, and GET / renders the panel collapsed", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/agent-onboarding-dismissed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismissed: true }),
    });
    assert.equal(setRes.status, 200);
    assert.equal((await setRes.json()).dismissed, true);

    const getRes = await fetch(`http://localhost:${port}/agent-onboarding-dismissed`);
    assert.equal((await getRes.json()).dismissed, true);

    const pageRes = await fetch(`http://localhost:${port}/`);
    const body = await pageRes.text();
    assert.match(
      body,
      /id="agent-onboarding-collapsed" style="display:flex;"/,
      "reload after dismiss must render the panel already collapsed server-side, not rely on client JS alone",
    );
    assert.match(body, /id="agent-onboarding-expanded" style="display:none;"/);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ao-07: POST /agent-onboarding-dismissed with a non-boolean value returns 400 and does not change the setting", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/agent-onboarding-dismissed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dismissed: "yes" }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "invalid_dismissed");

    const getRes = await fetch(`http://localhost:${port}/agent-onboarding-dismissed`);
    assert.equal((await getRes.json()).dismissed, false, "an invalid POST must not change the persisted setting");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ao-07: GET / (dashboard) first panel has the real, live curl one-liner and heimdall agent init command, not placeholder text", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /curl -fsSL https:\/\/mdostal\.github\.io\/heimdall\/install\.sh \| bash/);
    assert.match(body, /heimdall agent init/);
    assert.match(body, /~\/\.claude\/skills\//);
    assert.match(body, /id="agent-onboarding-panel"/);
    // ui-overhaul-1218: the lanes come first on the Lanes view; the compact
    // get-started panel follows them in the same view (it used to sit above
    // everything, which pushed the lanes below the fold).
    const lanesView = body.indexOf("data-view=\"lanes\" aria-labelledby");
    const lanesTable = body.indexOf("id=\"root\"");
    const panel = body.indexOf("id=\"agent-onboarding-panel\"");
    const nextView = body.indexOf("data-view=\"fleet\" aria-labelledby");
    assert.ok(lanesView >= 0 && lanesView < lanesTable && lanesTable < panel && panel < nextView,
      "the get-started panel must render in the Lanes view, after the lanes table");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rr-03: GET /routing-strategy defaults to 'priority' active with all 4 strategies listed as available", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/routing-strategy`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.active, "priority");
    assert.deepEqual(body.available.sort(), ["off", "priority", "round-robin", "scored"]);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-03: POST /routing-strategy sets the active strategy, and GET /routing-strategy reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/routing-strategy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ strategy: "round-robin" }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.active, "round-robin");

    const getRes = await fetch(`http://localhost:${port}/routing-strategy`);
    const getBody = await getRes.json();
    assert.equal(getBody.active, "round-robin");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-03: POST /routing-strategy with an unrecognized name returns 400 and does NOT change the active strategy", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/routing-strategy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ strategy: "not-a-real-strategy" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_strategy");

    const getRes = await fetch(`http://localhost:${port}/routing-strategy`);
    assert.equal((await getRes.json()).active, "priority", "an invalid POST must not change the persisted setting");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-da-03: GET /routing-policy returns the real config/routing-policy.yaml, read-only", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/routing-policy`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.version, "1.1");
    assert.ok(body.task_type_weights.planning, "expected the real policy's planning task-type weights");
    assert.equal(typeof body.headroom_floor, "number");
    assert.ok(["quality", "balanced", "economy"].includes(body.cost_preference));
    assert.equal(typeof body.experiments.enabled, "boolean");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-03: with the 'off' strategy active, GET /available-route always returns no_available_route, regardless of eligible candidates", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" });
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  for (const laneId of ["claude@demo-lane", "codex"]) {
    store.recordStatus({
      lane_id: laneId,
      status: "up",
      reset_at: null,
      reason: null,
      signal_source: "active_probe",
      observed_at: "2026-08-05T16:00:00.000Z",
    });
  }
  store.setSetting("routing_strategy", "off");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "no_available_route");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-03: with the 'round-robin' strategy active, consecutive GET /available-route calls pick different lanes", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" });
  store.upsertLane({ lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN" });
  for (const laneId of ["claude@demo-lane", "codex"]) {
    store.recordStatus({
      lane_id: laneId,
      status: "up",
      reset_at: null,
      reason: null,
      signal_source: "active_probe",
      observed_at: "2026-08-05T16:00:00.000Z",
    });
  }
  store.setSetting("routing_strategy", "round-robin");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const first = await (await fetch(`http://localhost:${port}/available-route?task-type=build`)).json();
    const second = await (await fetch(`http://localhost:${port}/available-route?task-type=build`)).json();
    assert.notEqual(first.lane_id, second.lane_id, "round-robin must not pick the same lane twice in a row with 2 eligible candidates");
  } finally {
    server.close();
    store.close();
  }
});

test("unknown routes return 404", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/nope`);
    assert.equal(res.status, 404);
  } finally {
    server.close();
    store.close();
  }
});

test("GET /healthz returns 200 without touching the registry or store", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("content-type"), "application/json");
    const body = await res.json();
    assert.equal(body.status, "ok");
  } finally {
    server.close();
    store.close();
  }
});

test("GET / (hdl-ui-01) returns 200 text/html and references /lanes for its data", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const body = await res.text();
    assert.match(body, /<table|<div id="root"/);
    assert.match(body, /fetch\("\/lanes"\)/, "the dashboard must fetch its data from Heimdall's own /lanes endpoint");
    // hdl-ao-07: the get-started panel legitimately displays a real external
    // URL as copy-paste text (the live install.sh curl one-liner) — that's
    // documentation content, not a network call the page itself makes. What
    // this test actually guards against is the page fetching assets FROM an
    // external host (CDN scripts/styles/fetches), so it checks those tags
    // specifically rather than banning any https:// substring in the body.
    assert.doesNotMatch(body, /<script[^>]+src="https?:\/\/(?!localhost)/, "no external <script src> (CDN scripts)");
    assert.doesNotMatch(body, /<link[^>]+href="https?:\/\/(?!localhost)/, "no external <link href> (CDN styles)");
    assert.doesNotMatch(body, /fetch\("https?:\/\/(?!localhost)/, "no external fetch() calls");
  } finally {
    server.close();
    store.close();
  }
});

test("GET / returns 200 even with zero declared lanes (empty-state is a client-side render, not a server error)", async () => {
  const registry = new LaneRegistry([], new EnvCredentialSource({}));
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /No lanes declared/, "the client-side empty-state message must be present in the served script");
  } finally {
    server.close();
    store.close();
  }
});

test("GET / (hdl-ui-01) — the served script guards against a null reset_at (structural check, no DOM execution)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(
      body,
      /if\s*\(\s*!resetAt\s*\)\s*return\s*""/,
      "formatResetAt must return an empty string for a null/falsy reset_at rather than formatting 'null' or producing Invalid Date",
    );
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mcp-01: setLaneOverride is independently callable without an HTTP server", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = setLaneOverride(registry, store, "claude@demo-lane", "disabled");
    assert.deepEqual(result, {
      ok: true,
      lane_id: "claude@demo-lane",
      manual_override: "disabled",
      override_reason: null,
      override_until: null,
    });
    assert.equal(store.getManualOverride("claude@demo-lane"), "disabled");
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: setLaneOverride returns {ok: false, error: 'unknown_lane', ...} for an undeclared lane — the exact shape the HTTP route 404s with", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = setLaneOverride(registry, store, "never-declared", "disabled");
    assert.deepEqual(result, { ok: false, error: "unknown_lane", lane_id: "never-declared" });
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: setLaneOverride returns {ok: false, error: 'invalid_override_state', ...} for a bad state value", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = setLaneOverride(registry, store, "claude@demo-lane", "not-a-real-state");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "invalid_override_state");
      assert.deepEqual(result.allowed_states.sort(), ["auto", "disabled", "enabled"]);
    }
  } finally {
    store.close();
  }
});

test("PANT-185: pushLaneStatus records the status with signal_source='passive' and returns it", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = pushLaneStatus(registry, store, "claude@demo-lane", "out_of_credit");
    assert.deepEqual(result, { ok: true, lane_id: "claude@demo-lane", status: "out_of_credit", signal_source: "passive", limit: null });
    const current = store.getCurrentStatus("claude@demo-lane");
    assert.equal(current?.status, "out_of_credit");
    assert.equal(current?.signal_source, "passive");
  } finally {
    store.close();
  }
});

test("PANT-2954: a pushed 'Credit balance is too low' failure is recorded as out_of_credit/billing_error", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = pushLaneStatus(
      registry,
      store,
      "claude@demo-lane",
      "down",
      'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."}}',
    );
    assert.equal(result.ok && result.status, "out_of_credit");
    const current = store.getCurrentStatus("claude@demo-lane");
    assert.equal(current?.status, "out_of_credit");
    assert.equal(current?.error_code, "billing_error");
    assert.match(current?.reason ?? "", /credit balance is too low/i);
  } finally {
    store.close();
  }
});

test("PANT-2954: a pushed 'up' is never turned into out_of_credit by its error text", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    pushLaneStatus(registry, store, "claude@demo-lane", "up", "Credit balance is too low");
    assert.equal(store.getCurrentStatus("claude@demo-lane")?.status, "up");
  } finally {
    store.close();
  }
});

test("PANT-185: pushLaneStatus returns {ok: false, error: 'unknown_lane'} for an undeclared lane", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = pushLaneStatus(registry, store, "never-declared", "down");
    assert.deepEqual(result, { ok: false, error: "unknown_lane", lane_id: "never-declared" });
  } finally {
    store.close();
  }
});

test("PANT-185: pushLaneStatus returns {ok: false, error: 'invalid_status'} for an unknown status value", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = pushLaneStatus(registry, store, "claude@demo-lane", "on_fire");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "invalid_status");
      assert.deepEqual([...result.allowed_statuses].sort(), [...LANE_STATUS_VALUES].sort());
    }
  } finally {
    store.close();
  }
});

test("PANT-185: PATCH /lanes/:id records out_of_credit and returns 200 with signal_source=passive", async () => {
  const server = createHttpServer(registryWithOneConfiguredLane(), new StateStore(":memory:"));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude%40demo-lane`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "out_of_credit" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.lane_id, "claude@demo-lane");
    assert.equal(body.status, "out_of_credit");
    assert.equal(body.signal_source, "passive");
  } finally {
    server.close();
  }
});

test("PANT-185: PATCH /lanes/:id returns 404 for an undeclared lane", async () => {
  const server = createHttpServer(registryWithOneConfiguredLane(), new StateStore(":memory:"));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://localhost:${port}/lanes/no-such-lane`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "down" }),
    });
    assert.equal(res.status, 404);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.error, "unknown_lane");
  } finally {
    server.close();
  }
});

test("PANT-185: PATCH /lanes/:id returns 400 for an invalid status value", async () => {
  const server = createHttpServer(registryWithOneConfiguredLane(), new StateStore(":memory:"));
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude%40demo-lane`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "totally-bogus" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json() as Record<string, unknown>;
    assert.equal(body.error, "invalid_status");
  } finally {
    server.close();
  }
});

test("hdl-mcp-01: setLaneResetAt is independently callable without an HTTP server", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  try {
    const result = setLaneResetAt(registry, store, "claude@demo-lane", future);
    assert.deepEqual(result, { ok: true, lane_id: "claude@demo-lane", manual_reset_at: future });
    assert.equal(store.getManualResetAt("claude@demo-lane"), future);
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: setLaneResetAt returns {ok: false, error: 'unknown_lane', ...} for an undeclared lane", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = setLaneResetAt(registry, store, "never-declared", new Date(Date.now() + 60_000).toISOString());
    assert.deepEqual(result, { ok: false, error: "unknown_lane", lane_id: "never-declared" });
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: setLaneResetAt(..., null) clears it and returns manual_reset_at: null", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    store.setManualResetAt("claude@demo-lane", new Date(Date.now() + 60_000).toISOString());
    const result = setLaneResetAt(registry, store, "claude@demo-lane", null);
    assert.deepEqual(result, { ok: true, lane_id: "claude@demo-lane", manual_reset_at: null });
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: setLaneResetAt rejects a past timestamp with {ok: false, error: 'reset_at_in_the_past'}", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const result = setLaneResetAt(registry, store, "claude@demo-lane", "2020-01-01T00:00:00.000Z");
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, "reset_at_in_the_past");
  } finally {
    store.close();
  }
});

test("hdl-mcp-01: addLane is independently callable without an HTTP server — unchanged response shape (restart_required, restart_command, no automatic restart)", () => {
  const registry = registryWithOneConfiguredLane();
  const envPath = tmpEnvPath();
  const addStore = new StateStore(":memory:");
  try {
    const result = addLane(registry, addStore, {
      lane_id: "gemini@ops",
      provider: "gemini",
      model: "gemini-3-pro",
      token: "secret-value",
    });
    assert.deepEqual(result, {
      ok: true,
      lane_id: "gemini@ops",
      credential_ref: "HEIMDALL_API_LANE_67656d696e69406f7073",
      restart_required: true,
      restart_command: "npm run dev",
    });
  } finally {
    addStore.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-mcp-01: addLane returns {ok: false, error: 'missing_field', field} naming the missing field", () => {
  const registry = registryWithOneConfiguredLane();
  const envPath = tmpEnvPath();
  const addStore = new StateStore(":memory:");
  try {
    const result = addLane(registry, addStore, { lane_id: "gemini@ops", provider: "gemini", model: "gemini-3-pro" });
    assert.deepEqual(result, { ok: false, error: "missing_field", field: "token" });
  } finally {
    addStore.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-mcp-01: addLane returns {ok: false, error: 'lane_already_declared', ...} for a lane already in the registry", () => {
  const registry = registryWithOneConfiguredLane();
  const envPath = tmpEnvPath();
  const addStore = new StateStore(":memory:");
  try {
    const result = addLane(registry, addStore, {
      lane_id: "claude@demo-lane",
      provider: "claude",
      model: "claude-sonnet",
      token: "x",
    });
    assert.deepEqual(result, {
      ok: false,
      error: "lane_already_declared",
      lane_id: "claude@demo-lane",
      lane: { lane_id: "claude@demo-lane", provider: "claude", model: "claude" },
    });
  } finally {
    addStore.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-lm-01: POST /lanes creates a lane in SQLite, and responds with restart_required", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const envPath = tmpEnvPath();
  const server = createHttpServer(registry, store, undefined, envPath);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lane_id: "gemini@ops", provider: "gemini", model: "gemini-3-pro", token: "secret-value" }),
    });
    assert.equal(res.status, 201);
    const body = await res.json();
    assert.equal(body.lane_id, "gemini@ops");
    assert.equal(body.credential_ref, "HEIMDALL_API_LANE_67656d696e69406f7073");
    assert.equal(body.restart_required, true);
    assert.equal(body.restart_command, "npm run dev");

    assert.equal(fs.existsSync(envPath), false);
    assert.equal(store.getLaneDeclarations()[0].token, "secret-value");

  } finally {
    server.close();
    store.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-lm-01: POST /lanes rejects a duplicate lane_id with 409", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const envPath = tmpEnvPath();
  const server = createHttpServer(registry, store, undefined, envPath);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lane_id: "claude@demo-lane", provider: "claude", model: "claude-sonnet", token: "x" }),
    });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.error, "lane_already_declared");
  } finally {
    server.close();
    store.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("PANT-1677: Pantheon can declare and override a tokenless lane in a running server", { timeout: 5_000 }, async () => {
  const store = new StateStore(":memory:");
  const registry = buildLaneRegistry({}, store);
  let resolveSnapshot!: (response: Response) => void;
  const snapshot = new Promise<Response>((resolve) => { resolveSnapshot = resolve; });
  const readRuntimeHealth: typeof fetch = async (url) => {
    assert.equal(url, "http://pantheon.test/api/runners/failover-routes");
    return snapshot;
  };
  const server = createHttpServer(
    registry, store, undefined, undefined, readRuntimeHealth, undefined, undefined, undefined, undefined, "http://pantheon.test",
  );
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const base = `http://localhost:${(server.address() as AddressInfo).port}/lanes`;
  const post = (url: string, data: object) => fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  });
  const declaration = {
    lane_id: "opencode:moonshot-kimi-k3",
    provider: "opencode",
    model: "moonshot/kimi-k3",
    source: "multica",
    multica_runtime_id: "runtime-1",
    multica_agent_ids: ["agent-1", "agent-2"],
  };
  try {
    const [first, second] = await Promise.all([post(base, declaration), post(base, declaration)]);
    const created = first.status === 201 ? first : second;
    const conflict = first.status === 201 ? second : first;
    assert.equal(created.status, 201);
    assert.deepEqual(await created.json(), { lane_id: declaration.lane_id, restart_required: false });
    assert.equal(conflict.status, 409);
    assert.deepEqual(await conflict.json(), {
      error: "lane_already_declared", lane_id: declaration.lane_id, lane: declaration,
    });

    const currentLane = async () => (await (await fetch(base)).json())[0];
    const pending = await currentLane();
    assert.equal(pending.lane_id, declaration.lane_id);
    assert.equal(pending.signal_state, "never_probed");
    assert.equal(pending.effective_enabled, false);
    assert.equal(pending.credential_configured, false);
    assert.deepEqual(pending.multica_agent_ids, declaration.multica_agent_ids);

    const override = `${base}/${encodeURIComponent(declaration.lane_id)}/override`;
    for (const state of ["disabled", "enabled", "auto"]) {
      assert.equal((await post(override, { state })).status, 200);
      const lane = await currentLane();
      assert.equal(lane.manual_override, state === "auto" ? null : state);
      assert.equal(lane.effective_enabled, state === "enabled");
    }

    const observed = new Promise<void>((resolve) => {
      const unsubscribe = store.events.onStatusChanged((event) => {
        if (event.to !== "up") return;
        unsubscribe();
        resolve();
      });
    });
    resolveSnapshot(Response.json({ enabled: true, runtimes: { online: { "runtime-1": true } } }));
    await observed;

    const healthy = await currentLane();
    assert.equal(healthy.status, "up");
    assert.equal(healthy.effective_enabled, true);
    assert.equal(healthy.multica_runtime_id, declaration.multica_runtime_id);
    assert.deepEqual(getLaneStatuses(buildLaneRegistry({}, store), store), [healthy]);
    assert.equal((await post(override, { state: "disabled" })).status, 200);
    const disabled = await currentLane();
    assert.equal(disabled.status, "up");
    assert.equal(disabled.manual_override, "disabled");
    assert.equal(disabled.effective_enabled, false);
    assert.equal((await post(override, { state: "enabled" })).status, 200);
    assert.equal((await currentLane()).effective_enabled, true);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-01: POST /lanes with a missing field returns 400 naming the field", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const envPath = tmpEnvPath();
  const server = createHttpServer(registry, store, undefined, envPath);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ lane_id: "gemini@ops", provider: "gemini", model: "gemini-3-pro" }), // no token
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "missing_field");
    assert.equal(body.field, "token");
  } finally {
    server.close();
    store.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-lm-01: POST /lanes with malformed JSON returns 400, not a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const envPath = tmpEnvPath();
  const server = createHttpServer(registry, store, undefined, envPath);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_json");
  } finally {
    server.close();
    store.close();
    fs.rmSync(envPath, { force: true });
  }
});

test("hdl-lm-02: GET /lanes reports credential_configured: true for a lane whose credential resolved", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const body = await res.json();
    assert.equal(body[0].credential_configured, true);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-02: GET /lanes reports credential_configured: false for a lane with an unresolved credential_ref, and never leaks the secret's env var name/value as a raw field", async () => {
  const registry = new LaneRegistry(
    [{ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "MISSING_TOKEN_VAR" }],
    new EnvCredentialSource({}), // MISSING_TOKEN_VAR is not set
  );
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const rawBody = await res.text();
    const body = JSON.parse(rawBody);
    assert.equal(body[0].credential_configured, false);
    assert.doesNotMatch(rawBody, /"credential":/, "the raw Lane.credential field must never be serialized");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-or-03: GET /lanes includes each lane's model and credential_ref (env-var name, not a secret)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const rawBody = await res.text();
    const body = JSON.parse(rawBody);
    assert.equal(body[0].credential_ref, "CLAUDE_TOKEN");
    assert.equal(body[0].model, "claude"); // no explicit model declared — falls back to provider
    assert.doesNotMatch(rawBody, /"secret"/, "the resolved secret VALUE must never be serialized");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: GET /lanes includes each lane's manual_reset_at (null when unset)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const body = await res.json();
    assert.equal(body[0].manual_reset_at, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: POST /lanes/:laneId/reset-at sets it and GET /lanes reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  try {
    const setRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: future }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.manual_reset_at, future);

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes[0].manual_reset_at, future);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: POST /lanes/:laneId/reset-at with reset_at: null clears a previously-set value", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();

  try {
    await fetch(`http://localhost:${port}/lanes/claude@demo-lane/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: future }),
    });
    const clearRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.manual_reset_at, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: POST /lanes/:laneId/reset-at for an unknown lane returns 404", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/never-declared/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: new Date(Date.now() + 60_000).toISOString() }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_lane");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: POST /lanes/:laneId/reset-at rejects a malformed timestamp with 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: "not-a-real-timestamp" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_reset_at");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-03: POST /lanes/:laneId/reset-at rejects a past timestamp with 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/reset-at`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reset_at: "2020-01-01T00:00:00.000Z" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "reset_at_in_the_past");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom sets it and GET /lanes reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: 500 }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.manual_headroom, 500);

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes[0].manual_headroom, 500);
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-2107: GET /lanes shows inferred, manual and effective headroom and which one is in effect", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    let lanes = await (await fetch(`http://localhost:${port}/lanes`)).json();
    assert.equal(lanes[0].headroom_source, "default");
    assert.equal(lanes[0].effective_headroom, 10000);
    assert.equal(lanes[0].inferred_headroom, null);

    store.setManualHeadroom("claude@demo-lane", 4000);
    lanes = await (await fetch(`http://localhost:${port}/lanes`)).json();
    assert.equal(lanes[0].headroom_source, "manual");
    assert.equal(lanes[0].effective_headroom, 4000);

    const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
    store.recordLimit(
      "claude@demo-lane",
      { kind: "weekly_all_models", scope: "account", model: null, state: "available", used_percent: 25, resets_at: resetsAt, reason: null },
      "active_probe",
      new Date().toISOString(),
    );
    lanes = await (await fetch(`http://localhost:${port}/lanes`)).json();
    assert.equal(lanes[0].headroom_source, "inferred");
    assert.equal(lanes[0].manual_headroom, 4000);
    assert.equal(lanes[0].configured_headroom, 4000);
    assert.equal(lanes[0].inferred_headroom, 3000);
    assert.equal(lanes[0].effective_headroom, 3000);
    assert.deepEqual(lanes[0].headroom_inferred_from, { kind: "weekly_all_models", used_percent: 25, resets_at: resetsAt });

    const status = await (await fetch(`http://localhost:${port}/status`)).json();
    const account = status.accounts.find((entry: { lane_id: string }) => entry.lane_id === "claude@demo-lane");
    assert.equal(account.headroom.headroom_source, "inferred");
    assert.equal(account.headroom.effective_headroom, 3000);
    assert.equal(account.headroom.manual_headroom, 4000);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom with headroom: null clears a previously-set value", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: 500 }),
    });
    const clearRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.manual_headroom, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom for an unknown lane returns 404", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/never-declared/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: 500 }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_lane");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom rejects a negative number with a structured 400, and GET /lanes still shows the lane", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: -5 }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_headroom");

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes.length, 1);
    assert.equal(lanes[0].lane_id, "claude@demo-lane");
    assert.equal(lanes[0].manual_headroom, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom rejects a non-finite value (NaN/Infinity via a non-number) with a structured 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ headroom: "not-a-number" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_headroom");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/cost-tier sets it and GET /lanes reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/cost-tier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cost_tier: "high" }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.manual_cost_tier, "high");

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes[0].manual_cost_tier, "high");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/cost-tier with cost_tier: null clears a previously-set value", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await fetch(`http://localhost:${port}/lanes/claude@demo-lane/cost-tier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cost_tier: "high" }),
    });
    const clearRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/cost-tier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cost_tier: null }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.manual_cost_tier, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/cost-tier for an unknown lane returns 404", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/never-declared/cost-tier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cost_tier: "high" }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_lane");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/cost-tier rejects a value outside low|medium|high with a structured 400, and GET /lanes still shows the lane", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/cost-tier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cost_tier: "ultra" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_cost_tier");
    assert.deepEqual(body.allowed_cost_tiers.sort(), ["high", "low", "medium"]);

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes.length, 1);
    assert.equal(lanes[0].lane_id, "claude@demo-lane");
    assert.equal(lanes[0].manual_cost_tier, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-01: POST /lanes/:laneId/headroom with malformed JSON returns 400, not a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/headroom`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_json");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mcp-01: setLaneHeadroom/setLaneCostTier are independently callable without an HTTP server", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");

  const headroomResult = setLaneHeadroom(registry, store, "claude@demo-lane", 500);
  assert.deepEqual(headroomResult, { ok: true, lane_id: "claude@demo-lane", manual_headroom: 500 });

  const costTierResult = setLaneCostTier(registry, store, "claude@demo-lane", "low");
  assert.deepEqual(costTierResult, { ok: true, lane_id: "claude@demo-lane", manual_cost_tier: "low" });

  store.close();
});

test("hdl-lo-01: GET /lanes includes each lane's manual_override state (null when unset)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes`);
    const body = await res.json();
    assert.equal(body.length, 1);
    assert.equal(body[0].manual_override, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-01: POST /lanes/:laneId/override sets the override and GET /lanes reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const overrideRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "disabled" }),
    });
    assert.equal(overrideRes.status, 200);
    const overrideBody = await overrideRes.json();
    assert.equal(overrideBody.manual_override, "disabled");

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes[0].manual_override, "disabled");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-override-reason: POST /lanes/:laneId/override accepts an optional reason, GET /lanes reflects it, and auto discards it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const overrideRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "disabled", reason: "cost review in progress" }),
    });
    assert.equal(overrideRes.status, 200);
    const overrideBody = await overrideRes.json();
    assert.equal(overrideBody.override_reason, "cost review in progress");

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    const lanes = await lanesRes.json();
    assert.equal(lanes[0].override_reason, "cost review in progress");

    const clearRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "auto", reason: "should be discarded" }),
    });
    const clearBody = await clearRes.json();
    assert.equal(clearBody.override_reason, null, "auto must discard any reason, not carry it forward");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-01: POST /lanes/:laneId/override with state: auto clears a previously-set override", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "enabled" }),
    });
    const clearRes = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "auto" }),
    });
    assert.equal(clearRes.status, 200);
    const clearBody = await clearRes.json();
    assert.equal(clearBody.manual_override, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-01: POST /lanes/:laneId/override for an unknown lane returns 404", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/never-declared/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "disabled" }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_lane");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-01: POST /lanes/:laneId/override with an invalid state returns 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ state: "not-a-real-state" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_override_state");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-01: POST /lanes/:laneId/override with malformed JSON returns 400, not a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/lanes/claude@demo-lane/override`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not valid json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_json");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-02: GET / (dashboard) includes override controls calling POST /lanes/:laneId/override", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /data-lane=/, "override controls must be data-lane-tagged for the click-delegation handler to read");
    assert.match(body, /data-state=/, "override controls must be data-state-tagged (enabled/disabled/auto)");
    assert.match(body, /"\/override"/, "the click handler must POST to the lane's /override endpoint");
    assert.match(body, /addEventListener\("click"/, "must use event delegation, not per-button listeners lost on re-render");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lo-02: GET / (dashboard) renders an override indicator distinct from the status badge", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /overrideBadge/, "must render a distinct override indicator, not fold override state into the status badge");
    assert.match(body, /if \(!manualOverride\) return ""/, "the override badge must render nothing when no override is set (not 'null' or an empty badge)");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-override-reason: GET / (dashboard) renders a reason input next to the override controls, sent along with state on click", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /override-reason-input/, "must render a reason input the operator can type into before overriding");
    assert.match(
      body,
      /body: JSON\.stringify\(\{ state: state, reason: reason, until: until \}\)/,
      "the click handler must send the reason input's current value alongside state",
    );
    assert.match(body, /override-reason-note/, "must render the persisted reason as a distinct, scoped element (not the shared .reason class also used for status text and the routing-policy panel)");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-04: GET / (dashboard) includes a Routing strategy panel that loads from and saves to /routing-strategy", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="routing-strategy-select"/);
    assert.match(body, /id="routing-strategy-save"/);
    assert.match(body, /id="routing-strategy-status"/);
    assert.match(body, /fetch\("\/routing-strategy"\)/, "the panel must load its state from GET /routing-strategy");
    assert.match(body, /"\/routing-strategy"/, "the save control must POST to /routing-strategy");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-da-03: GET / (dashboard) includes a Routing policy panel that loads from /routing-policy", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="routing-policy-root"/);
    assert.match(body, /fetch\("\/routing-policy"\)/, "the panel must load its state from GET /routing-policy");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rs-04: GET / (dashboard) visibly flags the 'off' strategy's consequence — never a silent/neutral dropdown", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /function renderRoutingStrategyStatus/);
    assert.match(body, /no_available_route/, "the panel's 'off' state must explain the consequence, not just show a value");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-04: GET / (dashboard) includes an Add Lane form posting to /lanes", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="add-lane-form"/);
    assert.match(body, /name="lane_id"/);
    assert.match(body, /name="provider"/);
    assert.match(body, /name="model"/);
    assert.match(body, /name="token"/);
    assert.match(body, /fetch\("\/lanes"/, "the form must POST to /lanes, not a different endpoint");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-04: GET / (dashboard) shows a token-configured indicator distinct from the status/override badges", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /function tokenChip/);
    assert.match(body, /chip-missing/, "must visually distinguish a missing token, not just omit an indicator");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-lm-04: GET / (dashboard) includes an editable reset-at control calling POST /lanes/:laneId/reset-at", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /type=\\"datetime-local\\"/);
    assert.match(body, /data-reset-save/);
    assert.match(body, /"\/reset-at"/, "the save control must POST to the lane's /reset-at endpoint");
    assert.match(body, /function toDatetimeLocalValue/, "must convert the stored UTC/ISO value into the input's local-time format");
  } finally {
    server.close();
    store.close();
  }
});

test("GET / does not change existing routes' behavior", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    assert.equal(lanesRes.status, 200);
    assert.equal(lanesRes.headers.get("content-type"), "application/json");

    const healthzRes = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(healthzRes.status, 200);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mc-05: GET /models returns the catalog after a refresh, optionally filtered by provider", async () => {
  const registry = registryWithOneConfiguredLane(); // provider: claude, credential_ref: CLAUDE_TOKEN
  const store = new StateStore(":memory:");
  const fetchImpl: typeof fetch = (async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "claude-opus-5", created_at: "2026-02-04T00:00:00Z" }] }),
    }) as unknown as Response) as typeof fetch;
  const server = createHttpServer(registry, store, undefined, undefined, fetchImpl);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const refreshRes = await fetch(`http://localhost:${port}/models/refresh`, { method: "POST" });
    assert.equal(refreshRes.status, 200);
    const refreshBody = await refreshRes.json();
    assert.equal(refreshBody.modelsSeen, 1);

    const listRes = await fetch(`http://localhost:${port}/models`);
    const catalog = await listRes.json();
    assert.equal(catalog.length, 1);
    assert.equal(catalog[0].model_id, "claude-opus-5");

    const filteredRes = await fetch(`http://localhost:${port}/models?provider=gemini`);
    const filtered = await filteredRes.json();
    assert.deepEqual(filtered, []);
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-1880: tracking moves a lane to the newest model of its own family, never Opus -> Fable", async (t) => {
  const previous = process.env.HEIMDALL_MODEL_TRACKING;
  process.env.HEIMDALL_MODEL_TRACKING = "best";
  t.after(() => {
    if (previous === undefined) delete process.env.HEIMDALL_MODEL_TRACKING;
    else process.env.HEIMDALL_MODEL_TRACKING = previous;
  });
  t.mock.timers.enable({ apis: ["setInterval", "Date"], now: new Date("2026-12-04T12:00:00Z") });
  const registry = new LaneRegistry(
    [{ lane_id: "claude@demo-lane", provider: "claude", model: "claude-opus-5-1", credential_ref: "CLAUDE_TOKEN" }],
    new EnvCredentialSource({ CLAUDE_TOKEN: "secret" }),
  );
  const store = new StateStore(":memory:");
  const lane = registry.list()[0];
  let opusNext = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    if (!String(url).includes("openrouter.ai")) return new Response(null, { status: 401 });
    assert.equal(new Headers(init?.headers).get("authorization"), null);
    return Response.json({ data: [
      { id: "anthropic/claude-opus-5.5", created: 1796200000 },
      ...(opusNext ? [{ id: "anthropic/claude-opus-5.6", created: 1796400000 }] : []),
      { id: "anthropic/claude-fable-5.2", created: 1796000000 },
      { id: "anthropic/claude-fable-5.3:batch", created: 1796300000 },
    ] });
  };
  const server = createHttpServer(registry, store, undefined, undefined, fetchImpl,
    undefined, undefined, undefined, undefined, undefined, true);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  });
  const { port } = server.address() as AddressInfo;
  const base = `http://localhost:${port}`;
  assert.equal(pushLaneStatus(registry, store, lane.lane_id, "up").ok, true);

  async function assertSelection(model: string, opus: string, refreshedAt: string) {
    const response = await fetch(`${base}/models/freshness`);
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.tracking, "best");
    assert.equal(report.providers[0].last_refreshed_at, refreshedAt);
    assert.deepEqual(report.providers[0].lanes, [{
      lane_id: lane.lane_id,
      best_model: model,
      best_by_family: { fable: "claude-fable-5-2", opus },
    }]);
    const route = await fetch(`${base}/available-route?task-type=build`);
    assert.equal(route.status, 200);
    assert.equal((await route.json()).model, model);
  }

  // Fable 5.2 is listed and newer-ranked, but the lane is on Opus, so it stays on Opus.
  await assertSelection("claude-opus-5-5", "claude-opus-5-5", "2026-12-04T12:00:00.000Z");
  opusNext = true;
  t.mock.timers.tick(24 * 60 * 60 * 1000);
  await assertSelection("claude-opus-5-6", "claude-opus-5-6", "2026-12-05T12:00:00.000Z");
});

test("PANT-1880: an unranked provider (OpenRouter) is not tracked to whatever shipped last", () => {
  assert.equal(modelFamily("openrouter", "qwen/qwen4-35b-a3b"), null);
  assert.equal(modelFamily("claude", "claude-sonnet-4-6"), "sonnet");
  assert.equal(modelFamily("gemini", "gemini-4-argon"), "");
});

test("hdl-mc-05: POST /models/:provider/:modelId toggles enabled, reflected in a subsequent GET /models", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const fetchImpl: typeof fetch = (async () =>
    ({
      ok: true,
      status: 200,
      json: async () => ({ data: [{ id: "claude-opus-5", created_at: "2026-02-04T00:00:00Z" }] }),
    }) as unknown as Response) as typeof fetch;
  const server = createHttpServer(registry, store, undefined, undefined, fetchImpl);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    await fetch(`http://localhost:${port}/models/refresh`, { method: "POST" });

    const toggleRes = await fetch(`http://localhost:${port}/models/claude/claude-opus-5`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: false }),
    });
    assert.equal(toggleRes.status, 200);

    const listRes = await fetch(`http://localhost:${port}/models?provider=claude`);
    const catalog = await listRes.json();
    assert.equal(catalog[0].enabled, false);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mc-05: POST /models/:provider/:modelId for a never-seen model returns 404 unknown_model, never a silent no-op", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/models/claude/never-seen-model`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_model");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mcd-01: GET / (dashboard) includes a Model catalog panel with a Refresh button and a container for the rendered catalog", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="model-catalog-refresh"/);
    assert.match(body, /id="model-catalog-root"/);
    assert.match(body, /id="model-catalog-banner"/);
    assert.match(body, /fetch\("\/models"\)/, "the panel must load its state from GET /models");
    assert.match(body, /fetch\("\/models\/refresh"/, "the Refresh button must POST to /models/refresh");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: GET / renders the model catalog as a tree (Terminal-origin widget, now universal)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /catalog-tree/, "must render the tree container class");
    assert.match(body, /tree-glyph/, "must render tree connector glyphs, not a flat table");
    assert.match(body, /model-flag/, "must render an enabled\\/disabled flag per model");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-unified-dashboard: GET / includes a Fleet Scope radar plotting lanes by severity", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="fleet-scope-root"/);
    assert.match(body, /SCOPE_RING/, "severity-to-ring mapping must be present");
    assert.match(body, /renderFleetScope/, "must render from the same live lane data render() receives, not separately fetched");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-mcd-01: GET / does not change existing routes' behavior (model-catalog panel is additive only)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    assert.equal(lanesRes.status, 200);
    const routingRes = await fetch(`http://localhost:${port}/routing-strategy`);
    assert.equal(routingRes.status, 200);
  } finally {
    server.close();
    store.close();
  }
});

function registryWithTwoClaudeLanes(): LaneRegistry {
  return new LaneRegistry(
    [
      { lane_id: "claude-a", provider: "claude", model: "claude-sonnet", credential_ref: "CLAUDE_A" },
      { lane_id: "claude-b", provider: "claude", model: "claude-sonnet", credential_ref: "CLAUDE_B" },
    ],
    new EnvCredentialSource({ CLAUDE_A: "secret-a", CLAUDE_B: "secret-b" }),
  );
}

test("hdl-rr-04: GET /rotation/:provider for an unmapped provider returns a structured 404, never throws", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/rotation/claude`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_provider");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rr-04: GET /rotation/:provider reports the active lane, never the resolved credential", async () => {
  const registry = registryWithTwoClaudeLanes();
  const store = new StateStore(":memory:");
  store.recordStatus({ lane_id: "claude-a", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  store.recordStatus({ lane_id: "claude-b", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  const controller = new RotationController(new ProviderScopedLaneRegistry(registry, "claude"), store);
  const rotationControllers = new Map([["claude", controller]]);
  const server = createHttpServer(registry, store, undefined, undefined, undefined, rotationControllers);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/rotation/claude`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.active_lane_id, "claude-a");
    assert.equal(JSON.stringify(body).includes("secret-a"), false, "the resolved credential must never appear in the response");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rr-04: POST /rotation/:provider/rotate advances to the next healthy lane, reflected in a subsequent GET", async () => {
  const registry = registryWithTwoClaudeLanes();
  const store = new StateStore(":memory:");
  store.recordStatus({ lane_id: "claude-a", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  store.recordStatus({ lane_id: "claude-b", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  const controller = new RotationController(new ProviderScopedLaneRegistry(registry, "claude"), store);
  const rotationControllers = new Map([["claude", controller]]);
  const server = createHttpServer(registry, store, undefined, undefined, undefined, rotationControllers);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // Establishes the active lane first — rotateToNextHealthy() with no
    // active lane set yet picks the first healthy lane, not "the next one
    // after nothing," matching RotationController's existing, already-tested
    // fromLaneId=null semantics (rotation-controller.test.ts).
    const initialRes = await fetch(`http://localhost:${port}/rotation/claude`);
    const initialBody = await initialRes.json();
    assert.equal(initialBody.active_lane_id, "claude-a");

    const rotateRes = await fetch(`http://localhost:${port}/rotation/claude/rotate`, { method: "POST" });
    assert.equal(rotateRes.status, 200);
    const rotateBody = await rotateRes.json();
    assert.equal(rotateBody.active_lane_id, "claude-b");

    const getRes = await fetch(`http://localhost:${port}/rotation/claude`);
    const getBody = await getRes.json();
    assert.equal(getBody.active_lane_id, "claude-b");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-03: GET /metrics returns 200 with valid Prometheus text format on an empty store, never a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/metrics`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/plain/);
    const body = await res.text();
    assert.match(body, /^# HELP heimdall_lanes /m);
    assert.match(body, /^# TYPE heimdall_lanes gauge$/m);
    // A declared-but-never-probed lane still counts as a lane, under
    // status="unknown" (PANT-823) — GET /lanes' "down" for it is the REQ-07
    // no-signal fallback, not an observed outage.
    assert.match(body, /heimdall_lanes\{provider="claude",status="unknown"\} 1/);
    assert.doesNotMatch(body, /heimdall_lanes\{provider="claude",status="down"\}/);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-03: GET /metrics reflects real telemetry_events counts with correct labels", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.recordTelemetryEvent("actuation_result", { provider: "claude", action: "disable", success: "true" });
  store.recordTelemetryEvent("actuation_result", { provider: "claude", action: "disable", success: "true" });
  store.recordTelemetryEvent("actuation_result", { provider: "claude", action: "enable", success: "false" });
  store.recordTelemetryEvent("rotation_event", { provider: "claude", kind: "capped" });
  store.recordTelemetryEvent("model_substitution", { provider: "claude" });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/metrics`);
    const body = await res.text();
    // PANT-824: removed — stub adapters can never produce actuation results.
    assert.doesNotMatch(body, /heimdall_actuation_results_total/);
    assert.match(body, /heimdall_rotation_events_total\{provider="claude",kind="capped"\} 1/);
    assert.match(body, /heimdall_model_substitutions_total\{provider="claude"\} 1/);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-04: GET / (dashboard) includes a Telemetry panel that loads from GET /metrics", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/`);
    const body = await res.text();
    assert.match(body, /id="telemetry-root"/);
    assert.match(body, /fetch\("\/metrics"\)/, "the panel must load its state from GET /metrics");
    assert.match(body, /heimdall_lane_last_probe_age_seconds/, "PANT-824: the panel summarizes the sensing metrics");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-ot-04: GET / does not change existing routes' behavior (Telemetry panel is additive only)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    assert.equal(lanesRes.status, 200);
    const metricsRes = await fetch(`http://localhost:${port}/metrics`);
    assert.equal(metricsRes.status, 200);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rof-01: POST /route/:decisionId/outcome closes the loop for a real decision_id from POST /route", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const routeRes = await fetch(`http://localhost:${port}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task_id: "rof-test-1", task_type: "build" }),
    });
    const routeBody = await routeRes.json();
    assert.ok(routeBody.decision_id, "POST /route must return a decision_id");

    const outcomeRes = await fetch(`http://localhost:${port}/route/${routeBody.decision_id}/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "success", actual_cost: 0.42 }),
    });
    assert.equal(outcomeRes.status, 200);
    const outcomeBody = await outcomeRes.json();
    assert.deepEqual(outcomeBody, { ok: true });
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-2064: POST /route names the chosen lane's provider, CLI and model", async () => {
  const env = { CLAUDE_TOKEN: "secret" };
  const registry = new LaneRegistry(
    [{ lane_id: "claude@demo-lane", provider: "claude", model: "claude-sonnet", credential_ref: "CLAUDE_TOKEN" }],
    new EnvCredentialSource(env),
  );
  const store = new StateStore(":memory:");
  store.recordStatus({ lane_id: "claude@demo-lane", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task_id: "pant-2064-cli", task_type: "build" }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.chosen_lane, "claude@demo-lane");
    assert.equal(body.provider, "claude");
    assert.equal(body.cli, "claude");
    assert.equal(body.model, "claude-sonnet");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rof-01: POST /route/:decisionId/outcome for an unknown decision_id returns 404, never a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/route/never-existed/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ outcome: "failure" }),
    });
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.deepEqual(body, { ok: false, error: "unknown_decision" });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-rof-01: POST /route/:decisionId/outcome with malformed JSON returns 400, not a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/route/some-id/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(res.status, 400);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-docs-viewer: GET /docs returns the index with links to every doc", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/docs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /text\/html/);
    const body = await res.text();
    assert.match(body, /href="\/docs\/architecture"/);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-docs-viewer: GET /docs/:slug renders a real doc, including a live Mermaid diagram", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/docs/architecture`);
    assert.equal(res.status, 200);
    const body = await res.text();
    assert.match(body, /Heimdall Architecture/);
    assert.match(body, /<pre class="mermaid">/);
    assert.match(body, /\/vendor\/mermaid\.min\.js/);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-docs-viewer: GET /docs/:slug for an unknown slug returns 404, never a crash", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/docs/nonexistent`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_doc");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-docs-viewer: GET /vendor/mermaid.min.js serves the real vendored bundle locally, no redirect/CDN", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/vendor/mermaid.min.js`, { redirect: "manual" });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /javascript/);
    const body = await res.text();
    assert.ok(body.length > 100_000, "expected the real mermaid bundle, not a stub");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-docs-viewer: GET / (dashboard) links to /docs, and existing routes are unaffected (additive only)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const dashRes = await fetch(`http://localhost:${port}/`);
    const dashBody = await dashRes.text();
    assert.match(dashBody, /href="\/docs"/);

    const lanesRes = await fetch(`http://localhost:${port}/lanes`);
    assert.equal(lanesRes.status, 200);
  } finally {
    server.close();
    store.close();
  }
});

// hdl-bp-04: setBackoffPolicy — mirrors setRoutingStrategy's exact
// validation/return shape (structured {error, allowed_policies} on an
// invalid name, never throws). No HTTP route exists for this yet
// (hdl-bp-05), so — like setLaneOverride above — it's tested by calling the
// shared function directly, independent of any HTTP server.

test("hdl-bp-04: setBackoffPolicy is independently callable without an HTTP server and persists the setting", () => {
  const store = new StateStore(":memory:");
  try {
    const result = setBackoffPolicy(store, "progressive");
    assert.deepEqual(result, { ok: true, active: "progressive" });
    assert.equal(store.getSetting("backoff_policy"), "progressive");
  } finally {
    store.close();
  }
});

test("hdl-bp-04: setBackoffPolicy returns {ok: false, error: 'invalid_policy', allowed_policies} for an unknown name, and does not throw", () => {
  const store = new StateStore(":memory:");
  try {
    const result = setBackoffPolicy(store, "not-a-real-policy");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.error, "invalid_policy");
      assert.deepEqual(result.allowed_policies.sort(), ["exponential", "progressive", "static"]);
    }
    assert.equal(store.getSetting("backoff_policy"), null, "an invalid name must not be persisted");
  } finally {
    store.close();
  }
});

test("hdl-bp-04: setBackoffPolicy rejects a non-string name the same way (returns invalid_policy, does not throw)", () => {
  const store = new StateStore(":memory:");
  try {
    const result = setBackoffPolicy(store, 42);
    assert.equal(result.ok, false);
  } finally {
    store.close();
  }
});

// hdl-bp-05: GET/POST /backoff-policy — mirrors GET/POST /routing-strategy's
// real shape exactly.

test("hdl-bp-05: GET /backoff-policy defaults to 'static' active with all 3 policies listed as available", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.active, "static");
    assert.deepEqual(body.available.sort(), ["exponential", "progressive", "static"]);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy with a valid name updates the setting, and GET /backoff-policy reflects it", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/backoff-policy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "exponential" }),
    });
    assert.equal(setRes.status, 200);
    const setBody = await setRes.json();
    assert.equal(setBody.active, "exponential");

    const getRes = await fetch(`http://localhost:${port}/backoff-policy`);
    assert.equal((await getRes.json()).active, "exponential");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy with an invalid name returns a structured 400 {error, allowed_policies}, does not throw, and does not change the active policy", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "not-a-real-policy" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_policy");
    assert.deepEqual(body.allowed_policies.sort(), ["exponential", "progressive", "static"]);

    const getRes = await fetch(`http://localhost:${port}/backoff-policy`);
    assert.equal((await getRes.json()).active, "static", "an invalid POST must not change the persisted setting");
  } finally {
    server.close();
    store.close();
  }
});

// hdl-bp-05: real integration test — POST /backoff-policy through the HTTP
// layer must actually change InProcessScheduler's computed delay via
// hdl-bp-04's live-settings wiring, not just persist an inert setting row.
// Same StateStore instance backs both the HTTP server and the scheduler, no
// scheduler restart between the POST and the next poll() tick.

test("hdl-bp-05: POST /backoff-policy against a real server changes InProcessScheduler's actual next-tick delay, live, no restart", async () => {
  const LANE: Lane = {
    lane_id: "claude@demo-lane",
    provider: "claude",
    credential_ref: "CLAUDE_TOKEN",
    credential: "fake",
  };
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: LANE.lane_id, provider: LANE.provider, credential_ref: LANE.credential_ref });
  store.recordStatus({
    lane_id: LANE.lane_id,
    status: "degraded",
    reset_at: null,
    reason: null,
    error_code: null,
    signal_source: "active_probe",
    observed_at: "2026-08-19T12:00:00.000Z",
  });

  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  const delays: number[] = [];
  const argus: ArgusEmitter = { emitTick: () => {}, emitStatusFlip: () => {}, emitActuationResult: () => {} };
  const scheduler = new InProcessScheduler({
    lane: LANE,
    pipeline: { refresh: async () => {} } as unknown as LanePipeline,
    store,
    argus,
    setTimeoutImpl: ((fn: () => void, ms: number) => {
      delays.push(ms);
      return {} as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout,
  });

  try {
    scheduler.start(); // delays[0]: default interval, unrelated to this test
    await scheduler.poll(); // 1st suspect tick, unset settings -> 'static' default: flat 5000
    assert.equal(delays.at(-1), 5_000, "byte-identical static default before any POST");

    // The live HTTP mutation under test — no scheduler restart follows this.
    const setRes = await fetch(`http://localhost:${port}/backoff-policy`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "exponential" }),
    });
    assert.equal(setRes.status, 200);
    await fetch(`http://localhost:${port}/backoff-policy/exponential-multiplier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 2 }),
    });

    await scheduler.poll(); // 2nd suspect tick: exponential(2) = 5000 * 2**(2-1) = 10000
    assert.equal(
      delays.at(-1),
      10_000,
      "the POST /backoff-policy change must take effect on the scheduler's very next tick, live, without a restart",
    );
  } finally {
    server.close();
    store.close();
  }
});

// hdl-bp-05: per-provider override routes.

test("hdl-bp-05: GET /backoff-policy/override/:provider for an unknown provider returns 404 unknown_provider", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy/override/not-a-real-provider`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, "unknown_provider");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: GET /backoff-policy/override/:provider for a known provider with no override set reports override:null, effective:global choice", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy/override/claude`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { provider: "claude", override: null, effective: "static" });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/override/:provider sets the override, GET reflects it, and clearing with policy:null falls back to the global choice", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const setRes = await fetch(`http://localhost:${port}/backoff-policy/override/ollama`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "static" }),
    });
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { provider: "ollama", override: "static" });

    const getRes = await fetch(`http://localhost:${port}/backoff-policy/override/ollama`);
    const getBody = await getRes.json();
    assert.equal(getBody.override, "static");
    assert.equal(getBody.effective, "static");

    const clearRes = await fetch(`http://localhost:${port}/backoff-policy/override/ollama`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: null }),
    });
    assert.equal(clearRes.status, 200);
    assert.deepEqual(await clearRes.json(), { provider: "ollama", override: null });

    const afterClearRes = await fetch(`http://localhost:${port}/backoff-policy/override/ollama`);
    assert.equal((await afterClearRes.json()).override, null);
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/override/:provider with an invalid policy name returns a structured 400, does not throw", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy/override/codex`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "not-a-real-policy" }),
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.equal(body.error, "invalid_policy");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/override/:provider for an unknown provider returns 404, not a 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/backoff-policy/override/not-a-real-provider`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ policy: "static" }),
    });
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, "unknown_provider");
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: setBackoffPolicyOverride is independently callable without an HTTP server", () => {
  const store = new StateStore(":memory:");
  try {
    const result = setBackoffPolicyOverride(store, "kimi", "progressive");
    assert.deepEqual(result, { ok: true, provider: "kimi", override: "progressive" });
    assert.equal(store.getSetting("backoff_policy_override_kimi"), "progressive");
  } finally {
    store.close();
  }
});

// hdl-bp-05: per-policy-parameter routes — individually GET/POST-able.

test("hdl-bp-05: GET/POST /backoff-policy/progressive-level-cap defaults to 10 and is independently settable", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const defaultRes = await fetch(`http://localhost:${port}/backoff-policy/progressive-level-cap`);
    assert.deepEqual(await defaultRes.json(), { value: 10 });

    const setRes = await fetch(`http://localhost:${port}/backoff-policy/progressive-level-cap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 4 }),
    });
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { value: 4 });

    const getRes = await fetch(`http://localhost:${port}/backoff-policy/progressive-level-cap`);
    assert.deepEqual(await getRes.json(), { value: 4 });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/progressive-level-cap rejects zero, negative, and non-integer values with a structured 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    for (const value of [0, -3, 2.5, "10", null]) {
      const res = await fetch(`http://localhost:${port}/backoff-policy/progressive-level-cap`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
      assert.equal(res.status, 400, `expected 400 for value=${JSON.stringify(value)}`);
      assert.equal((await res.json()).error, "invalid_level_cap");
    }
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: GET/POST /backoff-policy/exponential-multiplier defaults to 2 and is independently settable", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    assert.deepEqual(await (await fetch(`http://localhost:${port}/backoff-policy/exponential-multiplier`)).json(), { value: 2 });

    const setRes = await fetch(`http://localhost:${port}/backoff-policy/exponential-multiplier`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 3.5 }),
    });
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { value: 3.5 });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/exponential-multiplier rejects values <= 1 with a structured 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    for (const value of [1, 0.5, -2]) {
      const res = await fetch(`http://localhost:${port}/backoff-policy/exponential-multiplier`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
      assert.equal(res.status, 400, `expected 400 for value=${value}`);
      assert.equal((await res.json()).error, "invalid_multiplier");
    }
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: GET/POST /backoff-policy/exponential-ceiling-ms defaults to 300000 and is independently settable", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    assert.deepEqual(await (await fetch(`http://localhost:${port}/backoff-policy/exponential-ceiling-ms`)).json(), {
      value: 300_000,
    });

    const setRes = await fetch(`http://localhost:${port}/backoff-policy/exponential-ceiling-ms`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: 60_000 }),
    });
    assert.equal(setRes.status, 200);
    assert.deepEqual(await setRes.json(), { value: 60_000 });
  } finally {
    server.close();
    store.close();
  }
});

test("hdl-bp-05: POST /backoff-policy/exponential-ceiling-ms rejects a value at or below the base interval (5000ms) with a structured 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    for (const value of [5_000, 4_999, 0, -1]) {
      const res = await fetch(`http://localhost:${port}/backoff-policy/exponential-ceiling-ms`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value }),
      });
      assert.equal(res.status, 400, `expected 400 for value=${value}`);
      assert.equal((await res.json()).error, "invalid_ceiling_ms");
    }
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-2109: GET/POST /backoff-policy/no-reset-base-ms and no-reset-cap-ms default to 1 h / 24 h and validate against each other", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const url = (p: string) => `http://localhost:${port}/backoff-policy/${p}`;
  const post = (p: string, value: unknown) =>
    fetch(url(p), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ value }) });

  try {
    assert.deepEqual(await (await fetch(url("no-reset-base-ms"))).json(), { value: 3_600_000 });
    assert.deepEqual(await (await fetch(url("no-reset-cap-ms"))).json(), { value: 86_400_000 });

    const cases: Array<{ path: string; value: unknown; status: number; error?: string }> = [
      { path: "no-reset-base-ms", value: 0, status: 400, error: "invalid_no_reset_base_ms" },
      { path: "no-reset-base-ms", value: -1, status: 400, error: "invalid_no_reset_base_ms" },
      { path: "no-reset-base-ms", value: 1.5, status: 400, error: "invalid_no_reset_base_ms" },
      { path: "no-reset-base-ms", value: "3600000", status: 400, error: "invalid_no_reset_base_ms" },
      { path: "no-reset-base-ms", value: 86_400_001, status: 400, error: "invalid_no_reset_base_ms" },
      { path: "no-reset-base-ms", value: 1_800_000, status: 200 },
      { path: "no-reset-cap-ms", value: 1_799_999, status: 400, error: "invalid_no_reset_cap_ms" },
      { path: "no-reset-cap-ms", value: 7_200_000, status: 200 },
    ];
    for (const c of cases) {
      const res = await post(c.path, c.value);
      assert.equal(res.status, c.status, `${c.path} value=${String(c.value)}`);
      const body = await res.json();
      if (c.error) assert.equal(body.error, c.error);
      else assert.deepEqual(body, { value: c.value });
    }
    assert.deepEqual(await (await fetch(url("no-reset-base-ms"))).json(), { value: 1_800_000 });
    assert.deepEqual(await (await fetch(url("no-reset-cap-ms"))).json(), { value: 7_200_000 });
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-829: a request body over MAX_REQUEST_BODY_BYTES gets 413, not buffered or parsed", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const oversized = JSON.stringify({ theme: "terminal", padding: "x".repeat(MAX_REQUEST_BODY_BYTES) });
    const res = await fetch(`http://localhost:${port}/theme`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: oversized,
    });
    assert.equal(res.status, 413);
    assert.deepEqual(await res.json(), { error: "payload_too_large", max_bytes: MAX_REQUEST_BODY_BYTES });

    const getRes = await fetch(`http://localhost:${port}/theme`);
    assert.equal((await getRes.json()).active, "mission-control", "a rejected body must not be applied");
  } finally {
    server.close();
    server.closeAllConnections();
    store.close();
  }
});

test("PANT-829: a chunked body with no Content-Length is still capped at MAX_REQUEST_BODY_BYTES", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    // PANT-3081: drive the upload with node:http so the test controls the
    // timing. Writing stops as soon as the response arrives, and if the server
    // closes the socket mid-upload first, the client's EPIPE / ECONNRESET is
    // the cap holding too, not a failure.
    const chunk = Buffer.alloc(64 * 1024, "x");
    const outcome = await new Promise<{ status: number } | { reset: string }>((resolve, reject) => {
      let done = false;
      const finish = (result: { status: number } | { reset: string }): void => {
        if (done) return;
        done = true;
        resolve(result);
      };
      const req = http.request({
        port,
        path: "/theme",
        method: "POST",
        headers: { "content-type": "application/json", "x-pantheon-operator-token": TEST_OPERATOR_TOKEN },
      });
      req.on("response", (res) => {
        res.resume();
        finish({ status: res.statusCode ?? 0 });
      });
      req.on("error", (err: NodeJS.ErrnoException) => {
        if (done) return;
        if (err.code === "EPIPE" || err.code === "ECONNRESET") finish({ reset: err.code });
        else reject(err);
      });
      void (async () => {
        let sent = 0;
        while (!done && !req.destroyed && sent <= MAX_REQUEST_BODY_BYTES * 2) {
          sent += chunk.length;
          if (!req.write(chunk)) {
            await new Promise<void>((r) => {
              const wake = (): void => {
                req.off("drain", wake);
                req.off("close", wake);
                r();
              };
              req.on("drain", wake);
              req.on("close", wake);
            });
          }
        }
        if (!done && !req.destroyed) req.end();
      })();
    });
    if ("status" in outcome) assert.equal(outcome.status, 413);
    else assert.match(outcome.reset, /^(EPIPE|ECONNRESET)$/);

    const getRes = await fetch(`http://localhost:${port}/theme`);
    assert.equal((await getRes.json()).active, "mission-control", "a rejected body must not be applied");
  } finally {
    server.close();
    server.closeAllConnections();
    store.close();
  }
});

test("PANT-829: a body at the limit is still accepted, and invalid JSON is still a 400", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const base = JSON.stringify({ theme: "terminal", padding: "" });
    const atLimit = JSON.stringify({ theme: "terminal", padding: "x".repeat(MAX_REQUEST_BODY_BYTES - base.length) });
    assert.equal(Buffer.byteLength(atLimit), MAX_REQUEST_BODY_BYTES);
    const okRes = await fetch(`http://localhost:${port}/theme`, { method: "POST", body: atLimit });
    assert.equal(okRes.status, 200);

    const badRes = await fetch(`http://localhost:${port}/theme`, { method: "POST", body: "{not json" });
    assert.equal(badRes.status, 400);
    assert.deepEqual(await badRes.json(), { error: "invalid_json" });
  } finally {
    server.close();
    server.closeAllConnections();
    store.close();
  }
});

test("GET /events streams lane.status_changed within 1s of recordStatus() changing a lane (PANT-827)", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.upsertLane({ lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN" });
  store.recordStatus({
    lane_id: "claude@demo-lane",
    status: "up",
    reset_at: null,
    reason: null,
    signal_source: "active_probe",
    observed_at: "2026-09-27T10:00:00.000Z",
  });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();

  try {
    const res = await fetch(`http://localhost:${port}/events`, { signal: controller.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type") ?? "", /^text\/event-stream/);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const changedAt = Date.now();
    store.recordStatus({
      lane_id: "claude@demo-lane",
      status: "out_of_credit",
      reset_at: null,
      reason: "quota",
      error_code: "quota_exceeded",
      signal_source: "passive",
      observed_at: "2026-09-27T10:00:05.000Z",
    });

    let buffer = "";
    const deadline = setTimeout(() => controller.abort(), 1000);
    try {
      while (!/event: lane\.status_changed\ndata: .*\n\n/.test(buffer)) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(deadline);
    }
    assert.ok(Date.now() - changedAt < 1000, "event must arrive within 1s");

    const data = buffer.match(/event: lane\.status_changed\ndata: (.*)\n\n/)![1];
    const event = JSON.parse(data);
    assert.equal(event.lane_id, "claude@demo-lane");
    assert.equal(event.from, "up");
    assert.equal(event.to, "out_of_credit");
    assert.equal(event.error_code, "quota_exceeded");
    assert.equal(event.cause, "status");
  } finally {
    controller.abort();
    server.closeAllConnections();
    server.close();
    store.close();
  }

  // The closed stream unsubscribed from the store's emitter.
  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  assert.equal(store.events.listenerCount(), 0);
});

// heimdall#95: one bad request must never take the whole process (and every
// lane with it) down. These run in-process, so an unhandled rejection or
// uncaught exception here would fail the test file outright.
function missingPolicyPath(): string {
  return path.join(os.tmpdir(), `heimdall-no-policy-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
}

test("heimdall#95: POST /route with no routing policy file returns 503 routing_policy_unavailable, and GET /healthz still answers 200", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  useRoutePolicyPath(missingPolicyPath());

  try {
    const res = await fetch(`http://localhost:${port}/route`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ task_id: "no-policy-1", task_type: "build" }),
    });
    assert.equal(res.status, 503);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/);
    const body = await res.json();
    assert.equal(body.error, "routing_policy_unavailable");
    assert.match(body.detail, /Failed to load routing policy/);

    const health = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await health.json(), { status: "ok" });
  } finally {
    useRoutePolicyPath(undefined);
    server.close();
    store.close();
  }
});

test("heimdall#95: GET /available-route with the scored strategy active and no policy file returns 503, not a crash", async () => {
  const registry = registryWithRouteLanes();
  const store = new StateStore(":memory:");
  store.setSetting("routing_strategy", "scored");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  useRoutePolicyPath(missingPolicyPath());

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 503);
    const body = await res.json();
    assert.equal(body.error, "routing_policy_unavailable");

    const health = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    useRoutePolicyPath(undefined);
    server.close();
    store.close();
  }
});

test("heimdall#95: a handler that throws inside its body callback returns a JSON 500 and the server keeps serving", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.setSetting = () => {
    throw new Error("simulated settings write failure");
  };
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const res = await fetch(`http://localhost:${port}/theme`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ theme: "terminal" }),
    });
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.deepEqual(body, { error: "internal_error", detail: "simulated settings write failure" });

    const health = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    console.error = originalConsoleError;
    server.close();
    store.close();
  }
});

test("heimdall#95: a synchronous throw in a route returns a JSON 500 and the server keeps serving", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.getSetting = () => {
    throw new Error("simulated settings read failure");
  };
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const originalConsoleError = console.error;
  console.error = () => {};

  try {
    const res = await fetch(`http://localhost:${port}/available-route?task-type=build`);
    assert.equal(res.status, 500);
    const body = await res.json();
    assert.deepEqual(body, { error: "internal_error", detail: "simulated settings read failure" });

    const health = await fetch(`http://localhost:${port}/healthz`);
    assert.equal(health.status, 200);
  } finally {
    console.error = originalConsoleError;
    server.close();
    store.close();
  }
});

test("time-boxed override API validates deadlines and exposes effective policy", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore();
  const server = createHttpServer(registry, store);
  await new Promise<void>(resolve => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const url = `http://localhost:${port}`;
  const post = (body: object) => fetch(url + "/lanes/claude@demo-lane/override", {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  try {
    for (const until of ["garbage", 123, "2020-01-01T00:00:00Z", "2099-01-01T00:00:00"]) {
      assert.equal((await post({ state: "enabled", until })).status, 400);
    }
    const until = new Date(Date.now() + 60000).toISOString();
    assert.equal((await post({ state: "enabled", until })).status, 200);
    let lane = (await (await fetch(url + "/lanes")).json())[0];
    assert.equal(lane.override_until, until);
    assert.equal(lane.effective_enabled, true);
    store.expireOverrides(new Date(Date.now() + 120000));
    lane = (await (await fetch(url + "/lanes")).json())[0];
    assert.equal(lane.manual_override, null);
    assert.equal(lane.override_until, null);
    assert.equal(lane.effective_enabled, false);
    const html = await (await fetch(url + "/")).text();
    assert.match(html, /override-until-input/);
    assert.match(html, /Reverts to Auto at/);
  } finally { server.close(); store.close(); }
});

const FABLE_LIMIT_ERROR = "You've reached your Fable limit · resets Fri 1pm (America/Chicago). /upgrade or switch to Opus to continue.";

test("heimdall#142: a pushed Fable limit records only weekly_model:<id> and leaves the lane up", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const previous = process.env.HEIMDALL_CLAUDE_MODEL_ALIASES;
  process.env.HEIMDALL_CLAUDE_MODEL_ALIASES = "fable=claude-fable-5-2";
  try {
    const now = new Date("2026-11-15T15:00:00Z");
    pushLaneStatus(registry, store, "claude@demo-lane", "up", undefined, now);
    const result = pushLaneStatus(registry, store, "claude@demo-lane", "out_of_credit", FABLE_LIMIT_ERROR, now);
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.status, "up", "a per-model limit must not take the whole account out of routing");
      assert.equal(result.limit?.kind, "weekly_model:claude-fable-5-2");
    }
    assert.equal(store.getCurrentStatus("claude@demo-lane")?.status, "up");
    const limits = store.getLimits("claude@demo-lane", now);
    assert.deepEqual(limits.map((l) => [l.kind, l.state, l.resets_at, l.used_percent]), [
      ["weekly_model:claude-fable-5-2", "exhausted", "2026-11-20T19:00:00.000Z", null],
    ]);
    const status = getLaneStatuses(registry, store).find((s) => s.lane_id === "claude@demo-lane");
    assert.equal(status?.limits.length, 1, "lane status shows the limit");
  } finally {
    if (previous === undefined) delete process.env.HEIMDALL_CLAUDE_MODEL_ALIASES;
    else process.env.HEIMDALL_CLAUDE_MODEL_ALIASES = previous;
    store.close();
  }
});

test("heimdall#142: a pushed account-wide weekly limit records out_of_credit with the provider's reset time", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    const now = new Date("2026-11-15T15:00:00Z");
    const result = pushLaneStatus(registry, store, "claude@demo-lane", "out_of_credit",
      "You've hit your weekly limit · resets Mon 9am (UTC)", now);
    assert.equal(result.ok, true);
    const current = store.getCurrentStatus("claude@demo-lane");
    assert.equal(current?.status, "out_of_credit");
    assert.equal(current?.reset_at, "2026-11-16T09:00:00.000Z");
    assert.equal(store.getLimits("claude@demo-lane", now)[0]?.kind, "weekly_all_models");
  } finally {
    store.close();
  }
});

test("heimdall#142: pushLaneStatus rejects a non-string error", () => {
  const store = new StateStore(":memory:");
  try {
    const result = pushLaneStatus(registryWithOneConfiguredLane(), store, "claude@demo-lane", "down", { message: 1 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.error, "invalid_error");
  } finally {
    store.close();
  }
});

test("heimdall#142: PATCH with error, GET /lanes limits, POST /lanes/:id/limits/clear", async () => {
  const store = new StateStore(":memory:");
  const server = createHttpServer(registryWithOneConfiguredLane(), store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const base = `http://localhost:${port}/lanes/claude%40demo-lane`;
  try {
    const patch = await fetch(base, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ status: "out_of_credit", error: FABLE_LIMIT_ERROR }),
    });
    assert.equal(patch.status, 200);
    const patched = (await patch.json()) as { limit: { scope: string } | null };
    assert.equal(patched.limit?.scope, "model");

    const lanes = (await (await fetch(`http://localhost:${port}/lanes`)).json()) as Array<{ lane_id: string; limits: Array<{ kind: string }> }>;
    const lane = lanes.find((l) => l.lane_id === "claude@demo-lane");
    assert.equal(lane?.limits.length, 1);
    const kind = lane?.limits[0]?.kind;

    const post = (body: unknown) => fetch(`${base}/limits/clear`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal((await post({})).status, 400);
    const cleared = await post({ kind });
    assert.equal(cleared.status, 200);
    assert.deepEqual(((await cleared.json()) as { limits: unknown[] }).limits, []);
    assert.equal((await post({ kind })).status, 404);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("heimdall#142 slice 4: GET /model-swaps reports current swaps; /metrics counts swaps by causing limit", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  store.startLaneModelSwap("lane-a", "claude-fable-5-2", "claude-opus-5-5", JSON.stringify({ type: "limit", limits: [{ kind: "weekly_model:claude-fable-5-2" }] }), new Date());
  store.recordTelemetryEvent("model_swap", { provider: "claude", laneId: "lane-a", fromModel: "claude-fable-5-2", toModel: "claude-opus-5-5", cause: "weekly_model:claude-fable-5-2" });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;

  try {
    const res = await fetch(`http://localhost:${port}/model-swaps?limit=10`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.current.map((row: { lane_id: string; preferred_model: string; model: string }) => [row.lane_id, row.preferred_model, row.model]), [["lane-a", "claude-fable-5-2", "claude-opus-5-5"]]);
    assert.equal(body.current[0].cause.limits[0].kind, "weekly_model:claude-fable-5-2");
    assert.ok(Array.isArray(body.events));

    const bad = await fetch(`http://localhost:${port}/model-swaps?limit=abc`);
    assert.equal(bad.status, 400);

    const metrics = await (await fetch(`http://localhost:${port}/metrics`)).text();
    assert.match(metrics, /heimdall_model_swaps_total\{[^}]*event="swap"[^}]*cause="weekly_model:claude-fable-5-2"[^}]*\} 1/);
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-1325: POST/GET /lanes/:id/max-usage set and read max usage; GET /lanes and GET /max-usage carry it; paid fields refused", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const laneId = registry.list()[0].lane_id;
  const url = `http://localhost:${port}/lanes/${encodeURIComponent(laneId)}/max-usage`;
  const post = (body: unknown) => fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const on = await post({ enabled: true, until, reason: "release week" });
    assert.equal(on.status, 200);
    assert.equal((await on.json()).max_usage.enabled, true);

    const one = await (await fetch(url)).json();
    assert.equal(one.enabled, true);
    assert.equal(one.until, until);
    assert.equal(one.reason, "release week");

    const all = await (await fetch(`http://localhost:${port}/max-usage`)).json();
    assert.equal(all.lanes[0].lane_id, laneId);
    const lanes = await (await fetch(`http://localhost:${port}/lanes`)).json();
    assert.equal(lanes[0].max_usage.enabled, true);
    assert.deepEqual(lanes[0].max_usage.paid_switches.map((sw: { kind: string }) => sw.kind), ["credits", "spend_cap"]);

    const paid = await post({ enabled: true, until, spend_cap: 500 });
    assert.equal(paid.status, 400);
    assert.equal((await paid.json()).error, "not_a_heimdall_switch");
    const noUntil = await post({ enabled: true });
    assert.equal(noUntil.status, 400);
    assert.equal((await noUntil.json()).error, "invalid_until");
    const ghost = await fetch(`http://localhost:${port}/lanes/ghost/max-usage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: false }) });
    assert.equal(ghost.status, 404);
    assert.equal((await fetch(`http://localhost:${port}/lanes/ghost/max-usage`)).status, 404);

    const off = await post({ enabled: false });
    assert.equal(off.status, 200);
    assert.equal((await (await fetch(url)).json()).enabled, false);
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-1326: GET /status reports limits, models, mode and swaps; GET /events streams operator.alert", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  const laneId = "claude@demo-lane";
  const resetsAt = new Date(Date.now() + 3_600_000).toISOString();
  store.upsertLane({ lane_id: laneId, provider: "claude", credential_ref: "CLAUDE_TOKEN" });
  store.recordLimit(laneId, { kind: "weekly_all_models", scope: "account", model: null, state: "exhausted", used_percent: 100, resets_at: resetsAt, reason: "weekly limit" }, "passive", new Date().toISOString());
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  const controller = new AbortController();

  try {
    const res = await fetch(`http://localhost:${port}/status`);
    assert.equal(res.status, 200);
    const body = await res.json();
    const account = body.accounts.find((a: { lane_id: string }) => a.lane_id === laneId);
    assert.deepEqual(
      account.limits.map((l: { kind: string; state: string; used_percent: unknown; resets_at: unknown }) => [l.kind, l.state, l.used_percent, l.resets_at]),
      [["weekly_all_models", "exhausted", 100, resetsAt]],
    );
    assert.equal(account.mode.max_usage, false);
    assert.ok(Array.isArray(body.last_swaps));
    assert.ok(Array.isArray(body.alerts.open));
    assert.ok(!JSON.stringify(body).includes("secret"), "no credential in GET /status");
    assert.equal((await fetch(`http://localhost:${port}/status?swaps=abc`)).status, 400);

    const stream = await fetch(`http://localhost:${port}/events`, { signal: controller.signal });
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (!buffer.includes(": connected")) buffer += decoder.decode((await reader.read()).value, { stream: true });
    store.events.emitOperatorAlert({ id: 42, type: "premium_unavailable" });
    const deadline = setTimeout(() => controller.abort(), 1000);
    try {
      while (!/event: operator\.alert\ndata: .*\n\n/.test(buffer)) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
      }
    } finally {
      clearTimeout(deadline);
    }
    assert.equal(JSON.parse(buffer.match(/event: operator\.alert\ndata: (.*)\n\n/)![1]).id, 42);
  } finally {
    controller.abort();
    endEventStreams(server);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
  }
});

test("PANT-1567: GET /model-roles, /model-roles/:role (404 unknown_role) and /bakeoff", async () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  syncModelRolesToStore(store, loadModelRoles(path.resolve("config/model-roles.yaml")));
  store.enqueueBakeoffTrigger("openrouter", "google/gemini-5-test", "2026-11-30T00:00:00Z", "2026-12-01T00:00:00Z");
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const all = await (await fetch(`http://localhost:${port}/model-roles`)).json();
    assert.ok(all.roles.some((r: { role: string }) => r.role === "review"));
    const review = await (await fetch(`http://localhost:${port}/model-roles/review`)).json();
    assert.equal(review.role, "review");
    const missing = await fetch(`http://localhost:${port}/model-roles/nope`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, "unknown_role");
    const bakeoff = await (await fetch(`http://localhost:${port}/bakeoff`)).json();
    assert.equal(bakeoff.triggers[0].model_id, "google/gemini-5-test");
    assert.deepEqual(bakeoff.runs, []);
  } finally {
    server.close();
    store.close();
  }
});

test("PANT-2954: GET /agent-failover moves an agent off an out_of_credit lane and reports the env to set", async () => {
  const env = { CLAUDE_TOKEN: "secret", SUB_TOKEN: "t" };
  const registry = new LaneRegistry(
    [
      { lane_id: "claude@demo-lane", provider: "claude", credential_ref: "CLAUDE_TOKEN", models: [{ id: "claude-opus-5-5", tier: "premium" }] },
      { lane_id: "claude@sub", provider: "claude", credential_ref: "SUB_TOKEN", models: [{ id: "claude-opus-5-5", tier: "premium" }] },
    ],
    new EnvCredentialSource(env),
  );
  const store = new StateStore(":memory:");
  pushLaneStatus(registry, store, "claude@demo-lane", "down", "Credit balance is too low");
  store.recordStatus({ lane_id: "claude@sub", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  const previous = process.env.HEIMDALL_AGENT_FAILOVER_JSON;
  process.env.HEIMDALL_AGENT_FAILOVER_JSON = JSON.stringify({
    lane_env: { "claude@demo-lane": { CLAUDE_CONFIG_DIR: "/path/to/claude-api" }, "claude@sub": { CLAUDE_CONFIG_DIR: "/path/to/claude-sub" } },
    agents: [{ agent_id: "agent-1", lanes: ["claude@demo-lane", "claude@sub"] }],
  });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://localhost:${port}/agent-failover`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configured, true);
    assert.equal(body.agents[0].assigned_lane, "claude@sub");
    assert.equal(body.agents[0].failed_over, true);
    assert.deepEqual(body.agents[0].env, { CLAUDE_CONFIG_DIR: "/path/to/claude-sub" });
  } finally {
    if (previous === undefined) delete process.env.HEIMDALL_AGENT_FAILOVER_JSON;
    else process.env.HEIMDALL_AGENT_FAILOVER_JSON = previous;
    server.close();
    store.close();
  }
});

test("PANT-2954: getAgentFailover reports unconfigured, and a bad config as invalid_failover_config", () => {
  const registry = registryWithOneConfiguredLane();
  const store = new StateStore(":memory:");
  try {
    assert.deepEqual(getAgentFailover(registry, store, {}), { ok: true, configured: false, policy_error: null, agents: [] });
    const bad = getAgentFailover(registry, store, { HEIMDALL_AGENT_FAILOVER_JSON: "{not json" });
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.error, "invalid_failover_config");
  } finally {
    store.close();
  }
});
