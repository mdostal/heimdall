// PANT-2324: complexity-aware Fable/Opus routing over HTTP and MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHttpServer } from "./http-server.js";
import { callRouteSelectionTool } from "./mcp-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import type { LimitState } from "../core/limits.js";
import { useRouteLedgerPath, useRoutePolicyPath } from "../core/route-selector.js";
import { DEFAULT_POLICY_PATH } from "../core/routing/policy-loader.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();
useRouteLedgerPath(":memory:");

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";

async function withServer(fn: (port: number, store: StateStore, registry: LaneRegistry) => Promise<void>): Promise<void> {
  const policyPath = join(mkdtempSync(join(tmpdir(), "heimdall-complexity-api-")), "routing-policy.yaml");
  const policy = readFileSync(DEFAULT_POLICY_PATH, "utf8").replace("complexity_routing:\n  enabled: false\n", "complexity_routing:\n  enabled: true\n");
  writeFileSync(policyPath, policy, "utf8");
  useRoutePolicyPath(policyPath);
  const registry = new LaneRegistry(
    [
      { lane_id: "sub", provider: "claude", credential_ref: "SUB_TOKEN", model: FABLE, models: [{ id: FABLE }, { id: OPUS }], priority: 5 },
      { lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN", model: "gpt-6-astra-high", priority: 0 },
    ],
    { resolve: () => "secret" },
  );
  const store = new StateStore(":memory:");
  for (const lane_id of ["sub", "codex"]) {
    store.recordStatus({ lane_id, status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  }
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await fn((server.address() as AddressInfo).port, store, registry);
  } finally {
    server.close();
    store.close();
    useRoutePolicyPath(undefined);
    rmSync(dirname(policyPath), { recursive: true, force: true });
  }
}

function limit(store: StateStore, model: string, state: LimitState, usedPercent: number | null, resetsInHours: number): string {
  const resetsAt = new Date(Date.now() + resetsInHours * 3_600_000).toISOString();
  store.recordLimit("sub", { kind: `weekly_model:${model}`, scope: "model", model, state, used_percent: usedPercent, resets_at: resetsAt, reason: null }, "passive", new Date().toISOString());
  return resetsAt;
}

let seq = 0;
async function postRoute(port: number, body: Record<string, unknown>) {
  const res = await fetch(`http://localhost:${port}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task_id: `cx-api-${++seq}`, ...body }),
  });
  return { status: res.status, body: await res.json() };
}

test("complexity API: POST /route picks Fable for planning, review and complex build, Opus for standard build", async () => {
  await withServer(async (port) => {
    for (const [request, model, complexity] of [
      [{ task_type: "planning" }, FABLE, "standard"],
      [{ task_type: "review" }, FABLE, "standard"],
      [{ task_type: "build", complexity: "complex" }, FABLE, "complex"],
      [{ task_type: "build", complexity: "standard" }, OPUS, "standard"],
      [{ task_type: "build" }, OPUS, "standard"],
    ] as const) {
      const { status, body } = await postRoute(port, request);
      assert.equal(status, 200, JSON.stringify(request));
      assert.equal(body.chosen_lane, "sub");
      assert.equal(body.model, model);
      assert.equal(body.preferred_model, model);
      assert.equal(body.complexity, complexity);
      assert.equal(body.model_swap, null);
      assert.equal(body.model_selection.reason, "preferred");
    }
  });
});

test("complexity API: POST /route reports exhausted, over-pace and unknown-usage Fable", async () => {
  await withServer(async (port, store) => {
    limit(store, FABLE, "available", null, 144);
    const unknown = await postRoute(port, { task_type: "build", complexity: "complex" });
    assert.equal(unknown.body.model, FABLE);
    assert.equal(unknown.body.model_selection.fable_pace.basis, "used_percent_unknown");

    limit(store, FABLE, "available", 70, 144);
    const over = await postRoute(port, { task_type: "build", complexity: "complex" });
    assert.equal(over.body.model, OPUS);
    assert.equal(over.body.preferred_model, FABLE);
    assert.equal(over.body.model_selection.reason, "fable_over_pace");
    assert.equal(over.body.model_swap.cause.type, "pacing");

    limit(store, FABLE, "exhausted", 100, 30);
    const exhausted = await postRoute(port, { task_type: "review" });
    assert.equal(exhausted.body.model, OPUS);
    assert.equal(exhausted.body.model_selection.reason, "fable_exhausted");
    assert.equal(exhausted.body.model_swap.cause.type, "limit");
  });
});

test("complexity API: Fable and Opus both exhausted queues on POST /route, GET /available-route and MCP", async () => {
  await withServer(async (port, store, registry) => {
    limit(store, FABLE, "exhausted", 100, 30);
    const resetsAt = limit(store, OPUS, "exhausted", 100, 10);
    const post = await postRoute(port, { task_type: "build", complexity: "complex" });
    assert.equal(post.status, 200);
    assert.equal(post.body.verdict, "queue");
    assert.equal(post.body.chosen_lane, null);
    assert.equal(post.body.resets_at, resetsAt);

    const get = await fetch(`http://localhost:${port}/available-route?task-type=build&complexity=complex`);
    assert.equal(get.status, 404);
    const getBody = await get.json();
    assert.equal(getBody.verdict, "queue");
    assert.equal(getBody.resets_at, resetsAt);

    const mcp = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "cx-mcp-q", task_type: "planning" }).content[0].text);
    assert.equal(mcp.verdict, "queue");
    assert.equal(mcp.resets_at, resetsAt);
  });
});

test("complexity API: MCP route_selection takes complexity", async () => {
  await withServer(async (_port, store, registry) => {
    const complex = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "cx-mcp-1", task_type: "build", complexity: "complex" }).content[0].text);
    assert.equal(complex.model, FABLE);
    assert.equal(complex.complexity, "complex");
    const standard = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "cx-mcp-2", task_type: "build" }).content[0].text);
    assert.equal(standard.model, OPUS);
    const bad = JSON.parse(callRouteSelectionTool(registry, store, { task_id: "cx-mcp-3", task_type: "build", complexity: "huge" }).content[0].text);
    assert.equal(bad.ok, false);
    assert.equal(bad.error, "invalid_complexity");
  });
});

test("complexity API: an unknown complexity is a 400 on POST /route and GET /available-route", async () => {
  await withServer(async (port) => {
    const post = await postRoute(port, { task_type: "build", complexity: "huge" });
    assert.equal(post.status, 400);
    assert.equal(post.body.error, "invalid_complexity");
    assert.deepEqual(post.body.allowed_complexities, ["standard", "complex"]);
    const get = await fetch(`http://localhost:${port}/available-route?task-type=build&complexity=huge`);
    assert.equal(get.status, 400);
    assert.equal((await get.json()).error, "invalid_complexity");
  });
});
