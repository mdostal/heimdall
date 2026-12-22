// PANT-2956 (heimdall#138): the tier summary over POST /route, GET
// /routing-decisions and GET /metrics.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHttpServer } from "./http-server.js";
import { LaneRegistry } from "../core/lane-registry.js";
import { StateStore } from "../core/state-store.js";
import { useRouteLedgerPath, useRoutePolicyPath } from "../core/route-selector.js";
import { DEFAULT_POLICY_PATH } from "../core/routing/policy-loader.js";
import { useTestOperatorToken } from "../../test/helpers/operator-token.js";

useTestOperatorToken();

const LEVELS_POLICY = `
levels:
  models:
    claude-opus-5-5: premium
    claude-sonnet-5-5: standard
work_classes:
  planning:
    levels: [premium, standard]
`;

async function withServer(fn: (port: number, store: StateStore) => Promise<void>): Promise<void> {
  // A fresh ledger per test, so counts don't carry over.
  useRouteLedgerPath(":memory:");
  const policyPath = join(mkdtempSync(join(tmpdir(), "heimdall-tier-api-")), "routing-policy.yaml");
  writeFileSync(policyPath, readFileSync(DEFAULT_POLICY_PATH, "utf8") + LEVELS_POLICY, "utf8");
  useRoutePolicyPath(policyPath);
  const registry = new LaneRegistry(
    [
      { lane_id: "opus", provider: "claude", credential_ref: "OPUS_TOKEN", model: "claude-opus-5-5", priority: 5 },
      { lane_id: "sonnet", provider: "claude", credential_ref: "SONNET_TOKEN", model: "claude-sonnet-5-5", priority: 0 },
    ],
    { resolve: () => "secret" },
  );
  const store = new StateStore(":memory:");
  const now = new Date().toISOString();
  for (const lane_id of ["opus", "sonnet"]) {
    store.recordStatus({ lane_id, status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: now });
  }
  const server = createHttpServer(registry, store);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  try {
    await fn((server.address() as AddressInfo).port, store);
  } finally {
    server.close();
    store.close();
    useRoutePolicyPath(undefined);
    rmSync(dirname(policyPath), { recursive: true, force: true });
  }
}

function route(port: number, body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://localhost:${port}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("PANT-2956: POST /route records priority, tiers, wait and candidates; GET /routing-decisions reads them back", async () => {
  await withServer(async (port, store) => {
    const queuedSince = new Date(Date.now() - 120_000).toISOString();
    const routed = await (await route(port, { task_id: "t1", task_type: "build", work_class: "build", priority: "p0", queued_since: queuedSince, attempt: 2 })).json();
    assert.equal(routed.verdict, "route");
    assert.equal(routed.chosen_lane, "opus");

    store.recordLimit(
      "opus",
      { kind: "weekly_model:claude-opus-5-5", scope: "model", model: "claude-opus-5-5", state: "exhausted", used_percent: 100, resets_at: new Date(Date.now() + 3_600_000).toISOString(), reason: "limit" },
      "passive",
      new Date().toISOString(),
    );
    const queued = await (await route(port, { task_id: "t2", task_type: "build", work_class: "build", priority: "p0" })).json();
    assert.equal(queued.verdict, "queue");
    await route(port, { task_id: "t3", task_type: "planning", priority: "p2" });

    const res = await fetch(`http://localhost:${port}/routing-decisions?priority=p0&work_class=build`);
    assert.equal(res.status, 200);
    const page = await res.json();
    assert.equal(page.next_cursor, null);
    const [second, first] = page.decisions;
    assert.equal(first.decision_id, routed.decision_id);
    assert.equal(first.result, "lane");
    assert.equal(first.verdict, "route");
    assert.equal(first.priority, "p0");
    assert.equal(first.tier_requested, "premium");
    assert.equal(first.tier_served, "premium");
    assert.equal(first.queued_since, queuedSince);
    assert.ok(first.wait_ms >= 120_000 && first.wait_ms < 180_000, `wait_ms ${first.wait_ms}`);
    assert.equal(first.attempt, 2);
    assert.deepEqual(first.candidate_lanes_after_tier, ["opus"]);
    assert.match(first.policy_hash, /^[0-9a-f]{16}$/);
    assert.equal(first.tier_pin, null);
    assert.equal(first.candidate_lanes_sent, null);

    assert.equal(second.decision_id, queued.decision_id);
    assert.equal(second.result, "queue", "a level-gate queue is recorded as result=queue");
    assert.equal(second.tier_served, null);
    assert.equal(second.wait_ms, null);

    const paged = await (await fetch(`http://localhost:${port}/routing-decisions?limit=1`)).json();
    assert.equal(paged.decisions.length, 1);
    assert.ok(paged.next_cursor);
    const rest = await (await fetch(`http://localhost:${port}/routing-decisions?limit=5&cursor=${paged.next_cursor}`)).json();
    assert.equal(rest.decisions.length, 2);
  });
});

test("PANT-2956: GET /metrics exposes the verdict, premium wait and premium starved series with their labels", async () => {
  await withServer(async (port, store) => {
    await route(port, { task_id: "m1", task_type: "build", work_class: "build", priority: "p0", queued_since: new Date(Date.now() - 30_000).toISOString() });
    store.recordLimit(
      "opus",
      { kind: "weekly_model:claude-opus-5-5", scope: "model", model: "claude-opus-5-5", state: "exhausted", used_percent: 100, resets_at: new Date(Date.now() + 3_600_000).toISOString(), reason: "limit" },
      "passive",
      new Date().toISOString(),
    );
    await route(port, { task_id: "m2", task_type: "build", work_class: "build", priority: "p0" });

    const text = await (await fetch(`http://localhost:${port}/metrics`)).text();
    assert.match(text, /# TYPE heimdall_route_verdicts_total counter/);
    assert.match(text, /^heimdall_route_verdicts_total\{work_class="build",priority="p0",verdict="route",tier_served="premium"\} 1$/m);
    assert.match(text, /^heimdall_route_verdicts_total\{work_class="build",priority="p0",verdict="queue",tier_served="none"\} 1$/m);
    assert.match(text, /# TYPE heimdall_premium_queue_wait_seconds histogram/);
    assert.match(text, /^heimdall_premium_queue_wait_seconds_bucket\{priority="p0",le="10"\} 0$/m);
    assert.match(text, /^heimdall_premium_queue_wait_seconds_bucket\{priority="p0",le="60"\} 1$/m);
    assert.match(text, /^heimdall_premium_queue_wait_seconds_bucket\{priority="p0",le="\+Inf"\} 1$/m);
    assert.match(text, /^heimdall_premium_queue_wait_seconds_count\{priority="p0"\} 1$/m);
    assert.match(text, /# TYPE heimdall_premium_starved_total counter/);
    assert.match(text, /^heimdall_premium_starved_total\{priority="p0"\} 1$/m);
    assert.match(text, /^heimdall_routing_decisions_total\{result="queue"\} 1$/m);
  });
});

test("PANT-2956: invalid priority, queued_since, attempt and query parameters answer 400", async () => {
  await withServer(async (port) => {
    for (const [body, error] of [
      [{ priority: "urgent" }, "invalid_priority"],
      [{ queued_since: "yesterday" }, "invalid_queued_since"],
      [{ attempt: 0 }, "invalid_attempt"],
    ] as const) {
      const res = await route(port, { task_id: "bad", task_type: "build", ...body });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, error);
    }
    for (const [query, error] of [
      ["limit=0", "invalid_limit"],
      ["priority=p9", "invalid_priority"],
      ["since=soon", "invalid_since"],
      ["cursor=nope", "invalid_cursor"],
    ]) {
      const res = await fetch(`http://localhost:${port}/routing-decisions?${query}`);
      assert.equal(res.status, 400, query);
      assert.equal((await res.json()).error, error, query);
    }
  });
});
