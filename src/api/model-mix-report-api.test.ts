// PANT-2325: GET /reports/model-mix over decisions made through POST /route and MCP.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHttpServer } from "./http-server.js";
import { callRouteSelectionTool } from "./mcp-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import type { LimitState } from "../core/limits.js";
import { closeRouteLedgers, useRouteLedgerPath, useRoutePolicyPath } from "../core/route-selector.js";
import { DEFAULT_POLICY_PATH } from "../core/routing/policy-loader.js";
import { runReportCommand } from "../cli/route-command.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";

async function withServer(fn: (port: number, store: StateStore, registry: LaneRegistry) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-model-mix-"));
  const policyPath = join(dir, "routing-policy.yaml");
  const policy = readFileSync(DEFAULT_POLICY_PATH, "utf8").replace("complexity_routing:\n  enabled: false\n", "complexity_routing:\n  enabled: true\n");
  writeFileSync(policyPath, policy, "utf8");
  useRoutePolicyPath(policyPath);
  // A fresh ledger per test, so each report sees only its own decisions.
  useRouteLedgerPath(join(dir, "ledger.db"));
  const registry = new LaneRegistry(
    [{ lane_id: "sub", provider: "claude", credential_ref: "SUB_TOKEN", model: FABLE, models: [{ id: FABLE }, { id: OPUS }], priority: 5 }],
    { resolve: () => "secret" },
  );
  const store = new StateStore(":memory:");
  store.recordStatus({ lane_id: "sub", status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await fn((server.address() as AddressInfo).port, store, registry);
  } finally {
    server.close();
    store.close();
    closeRouteLedgers();
    useRoutePolicyPath(undefined);
    rmSync(dir, { recursive: true, force: true });
  }
}

function limit(store: StateStore, model: string, state: LimitState, usedPercent: number | null, resetsInHours: number): void {
  const resetsAt = new Date(Date.now() + resetsInHours * 3_600_000).toISOString();
  store.recordLimit("sub", { kind: `weekly_model:${model}`, scope: "model", model, state, used_percent: usedPercent, resets_at: resetsAt, reason: null }, "passive", new Date().toISOString());
}

let seq = 0;
async function postRoute(port: number, body: Record<string, unknown>) {
  const res = await fetch(`http://localhost:${port}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ task_id: `mix-${++seq}`, ...body }),
  });
  assert.equal(res.status, 200);
  return res.json();
}

async function getReport(port: number, query = "") {
  const res = await fetch(`http://localhost:${port}/reports/model-mix${query}`);
  return { status: res.status, body: await res.json() };
}

test("model-mix API: an empty ledger reports a zeroed 7-day window", async () => {
  await withServer(async (port) => {
    const { status, body } = await getReport(port);
    assert.equal(status, 200);
    assert.equal(body.window.days, 7);
    assert.equal(body.totals.total, 0);
    assert.equal(body.totals.fable_share, null);
    assert.deepEqual(body.models, { fable: FABLE, opus: OPUS });
    assert.equal(body.limit_hits.count, 0);
    assert.equal(body.pacing_fallbacks.count, 0);
  });
});

test("model-mix API: an invalid days is a 400", async () => {
  await withServer(async (port) => {
    for (const days of ["0", "91", "abc", "2.5"]) {
      const { status, body } = await getReport(port, `?days=${days}`);
      assert.equal(status, 400, days);
      assert.equal(body.error, "invalid_days");
    }
    assert.equal((await getReport(port, "?days=30")).body.window.days, 30);
  });
});

test("model-mix API: routed decisions persist model, complexity and fallback reason and aggregate by work class, complexity, lane and workspace", async () => {
  await withServer(async (port, store, registry) => {
    await postRoute(port, { task_type: "planning", workspace: "pantheon" });
    await postRoute(port, { task_type: "build", complexity: "complex", workspace: "Firefly-Events" });
    await postRoute(port, { task_type: "build", workspace: "pantheon" });
    JSON.parse(callRouteSelectionTool(registry, store, { task_id: "mix-mcp", task_type: "review" }).content[0].text);

    // Fable over pace: complex build falls back to Opus.
    limit(store, FABLE, "available", 70, 144);
    const paced = await postRoute(port, { task_type: "build", complexity: "complex", workspace: "pantheon" });
    assert.equal(paced.model, OPUS);

    // Fable exhausted: review falls back to Opus.
    limit(store, FABLE, "exhausted", 100, 30);
    await postRoute(port, { task_type: "review", workspace: "pantheon" });

    // Opus exhausted too: queue.
    limit(store, OPUS, "exhausted", 100, 10);
    const queued = await postRoute(port, { task_type: "build", complexity: "complex", workspace: "pantheon" });
    assert.equal(queued.verdict, "queue");

    const { body } = await getReport(port, "?days=7");
    assert.equal(body.totals.total, 7);
    assert.equal(body.totals.fable, 3);
    assert.equal(body.totals.opus, 3);
    assert.equal(body.totals.queued, 1);
    assert.equal(body.totals.fable_share, 0.5);

    const pair = (workClass: string, complexity: string) =>
      body.by_work_class_complexity.find((g: { work_class: string; complexity: string }) => g.work_class === workClass && g.complexity === complexity);
    assert.deepEqual([pair("build", "complex").fable, pair("build", "complex").opus, pair("build", "complex").queued], [1, 1, 1]);
    assert.deepEqual([pair("build", "standard").fable, pair("build", "standard").opus], [0, 1]);
    assert.deepEqual([pair("review", "standard").fable, pair("review", "standard").opus], [1, 1]);
    assert.equal(pair("planning", "standard").fable, 1);

    const workspaces = Object.fromEntries(body.by_workspace.map((g: { workspace: string; total: number }) => [g.workspace, g.total]));
    assert.deepEqual(workspaces, { pantheon: 5, "firefly-events": 1, unknown: 1 });
    const lanes = Object.fromEntries(body.by_lane.map((g: { lane_id: string; total: number }) => [g.lane_id, g.total]));
    assert.deepEqual(lanes, { sub: 6, "(none)": 1 });

    assert.equal(body.pacing_fallbacks.count, 1);
    assert.equal(body.pacing_fallbacks.events[0].model, OPUS);
    assert.equal(body.limit_hits.count, 2);
    assert.deepEqual(body.limit_hits.by_kind, { fallback: 1, queue: 1 });
    assert.equal(body.limit_hits.by_model.fable, 2);
    assert.ok(body.limit_hits.events.every((e: { at: string }) => Number.isFinite(Date.parse(e.at))));
    assert.deepEqual(body.fallback_reasons, { fable_over_pace: 1, fable_exhausted: 1 });

    // The CLI reads the same ledger and report.
    const lines: string[] = [];
    assert.equal(runReportCommand(["model-mix", "--days=7"], (line) => lines.push(line)), 0);
    assert.equal(JSON.parse(lines[0]).totals.total, 7);
    lines.length = 0;
    assert.equal(runReportCommand(["model-mix", "--format", "table"], (line) => lines.push(line)), 0);
    assert.match(lines[0], /Pacing fallbacks: 1/);
    const errors: string[] = [];
    assert.equal(runReportCommand(["model-mix", "--days=0"], () => {}, (line) => errors.push(line)), 1);
    assert.equal(runReportCommand(["nope"], () => {}, (line) => errors.push(line)), 1);
  });
});
