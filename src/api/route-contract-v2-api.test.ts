// heimdall#136 (PANT-4625): route contract v2 over POST /route — work_class,
// priority, queued_since, attempt, tier_pin and candidate_lanes in; a
// route | queue | downgrade | no_route verdict out, with the ledger columns.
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

// The shipped policy, plus one class whose floor allows a downgrade (the
// shipped classes are either premium-floored or free-form).
function testPolicy(): string {
  const shipped = readFileSync(DEFAULT_POLICY_PATH, "utf8");
  const docsLine = shipped.split("\n").find((line) => line.startsWith("  docs:"));
  assert.ok(docsLine, "the shipped policy has a docs work class");
  return shipped.replace(
    docsLine,
    `${docsLine}\n  research:     { task_type: planning, tier_floor: standard, tier_prefer: premium, on_unavailable: downgrade, downgrade_to: standard }`,
  );
}

const LANES = [
  { lane_id: "opus", provider: "claude", credential_ref: "OPUS_TOKEN", model: "claude-opus-5-5", priority: 0 },
  { lane_id: "sonnet", provider: "claude", credential_ref: "SONNET_TOKEN", model: "claude-sonnet-5-5", priority: 5 },
  { lane_id: "haiku", provider: "claude", credential_ref: "HAIKU_TOKEN", model: "claude-haiku-5-5", priority: 9 },
];

async function withServer(fn: (port: number, store: StateStore) => Promise<void>): Promise<void> {
  useRouteLedgerPath(":memory:");
  const policyPath = join(mkdtempSync(join(tmpdir(), "heimdall-contract-v2-")), "routing-policy.yaml");
  writeFileSync(policyPath, testPolicy(), "utf8");
  useRoutePolicyPath(policyPath);
  const registry = new LaneRegistry(LANES, { resolve: () => "secret" });
  const store = new StateStore(":memory:");
  const now = new Date().toISOString();
  for (const { lane_id } of LANES) {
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

function down(store: StateStore, lane_id: string, status: "out_of_credit" | "down", reset_at: string | null = null): void {
  store.recordStatus({ lane_id, status, reset_at, reason: status, signal_source: "passive", observed_at: new Date().toISOString() });
}

async function route(port: number, body: Record<string, unknown>): Promise<{ status: number; body: any }> {
  const res = await fetch(`http://localhost:${port}/route`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

async function decision(port: number, decisionId: string): Promise<any> {
  const page = await (await fetch(`http://localhost:${port}/routing-decisions?limit=500`)).json();
  return page.decisions.find((row: { decision_id: string }) => row.decision_id === decisionId);
}

test("heimdall#136: p0 with premium up routes premium", async () => {
  await withServer(async (port) => {
    const { status, body } = await route(port, { task_id: "p0-up", task_type: "build", work_class: "build", priority: "p0" });
    assert.equal(status, 200);
    assert.equal(body.verdict, "route");
    assert.equal(body.chosen_lane, "opus");
    assert.equal(body.retry_after, null);
    assert.equal(body.downgrade_reason, null);
    assert.equal(body.class_policy.tier_floor, "premium");
    assert.equal(body.class_policy.tier_served, "premium");
  });
});

test("heimdall#136: p0 with premium out_of_credit queues with retry_after at the observed reset", async () => {
  await withServer(async (port, store) => {
    const resetAt = new Date(Date.now() + 2 * 3_600_000).toISOString();
    down(store, "opus", "out_of_credit", resetAt);
    const { body } = await route(port, { task_id: "p0-ooc", task_type: "build", work_class: "docs", priority: "p0" });
    assert.equal(body.verdict, "queue", "p0 lifts even a free-form class to a premium floor");
    assert.equal(body.chosen_lane, null);
    assert.equal(body.retry_after, resetAt);
    assert.equal(body.retry_after_source, "observed_reset");
    assert.equal(body.resets_at, resetAt);
    const row = await decision(port, body.decision_id);
    assert.equal(row.verdict, "queue");
    assert.equal(row.tier_requested, "premium");
    assert.equal(row.tier_served, null);
  });
});

test("heimdall#136: an incident with no premium lane queues; nothing is served below its floor", async () => {
  await withServer(async (port, store) => {
    down(store, "opus", "down");
    for (const priority of ["p0", "p1", "p2", "p3"]) {
      const { body } = await route(port, { task_id: `incident-${priority}`, task_type: "build", work_class: "incident", priority, queued_since: new Date(Date.now() - 3 * 3_600_000).toISOString() });
      assert.equal(body.verdict, "queue", `incident at ${priority}`);
      assert.equal(body.chosen_lane, null, `incident at ${priority} is never served by a standard or economy lane`);
      assert.ok(body.retry_after, "a queue carries retry_after");
      assert.equal(body.retry_after_source, "poll_interval", "a down lane with no reset time: ask again after the poll interval");
    }
  });
});

test("heimdall#136: a class whose floor allows it downgrades with a reason, and the ledger records it", async () => {
  await withServer(async (port, store) => {
    down(store, "opus", "out_of_credit");
    const { body } = await route(port, { task_id: "research-1", task_type: "planning", work_class: "research", priority: "p2", attempt: 1 });
    assert.equal(body.verdict, "downgrade");
    assert.equal(body.chosen_lane, "sonnet", "the downgrade stops at the standard floor, never haiku");
    assert.match(body.downgrade_reason, /no premium lane usable; downgraded to standard by the research downgrade rule \(floor standard\)/);
    assert.equal(body.retry_after, null);
    const row = await decision(port, body.decision_id);
    assert.equal(row.verdict, "downgrade");
    assert.equal(row.tier_requested, "premium");
    assert.equal(row.tier_served, "standard");
    assert.equal(row.downgrade_reason, body.downgrade_reason);
    assert.deepEqual(row.candidate_lanes_after_tier, ["sonnet"]);

    down(store, "sonnet", "down");
    const floor = await route(port, { task_id: "research-2", task_type: "planning", work_class: "research", priority: "p2" });
    assert.equal(floor.body.verdict, "queue", "only the economy lane is left: below the floor, so queue");
    assert.equal(floor.body.chosen_lane, null);
  });
});

test("heimdall#136: p1 downgrade_after waits max_wait from queued_since, then downgrades", async () => {
  await withServer(async (port, store) => {
    down(store, "opus", "out_of_credit");
    const recent = new Date(Date.now() - 5 * 60_000).toISOString();
    const early = await route(port, { task_id: "p1-early", task_type: "planning", work_class: "research", priority: "p1", queued_since: recent });
    assert.equal(early.body.verdict, "queue");
    assert.equal(early.body.retry_after_source, "max_wait");
    assert.equal(early.body.retry_after, new Date(Date.parse(recent) + 30 * 60_000).toISOString());

    const late = await route(port, { task_id: "p1-late", task_type: "planning", work_class: "research", priority: "p1", queued_since: new Date(Date.now() - 45 * 60_000).toISOString() });
    assert.equal(late.body.verdict, "downgrade");
    assert.equal(late.body.chosen_lane, "sonnet");
    assert.match(late.body.downgrade_reason, /after waiting 45m \(max_wait 30m\)/);
  });
});

test("heimdall#136: a free-form class picks the cheapest healthy lane", async () => {
  await withServer(async (port, store) => {
    const cheapest = await route(port, { task_id: "docs-1", task_type: "build", work_class: "docs", priority: "p2" });
    assert.equal(cheapest.body.verdict, "route");
    assert.equal(cheapest.body.chosen_lane, "haiku");
    assert.equal(cheapest.body.class_policy.free_form, true);

    down(store, "haiku", "down");
    const next = await route(port, { task_id: "docs-2", task_type: "build", work_class: "docs", priority: "p2" });
    assert.equal(next.body.chosen_lane, "sonnet", "with economy down, the next cheapest healthy tier");
  });
});

test("heimdall#136: candidate_lanes that leave out every premium lane give queue or no_route, never a lane outside the list", async () => {
  await withServer(async (port, store) => {
    const narrowed = await route(port, { task_id: "cl-1", task_type: "build", work_class: "build", candidate_lanes: ["sonnet", "haiku"] });
    assert.equal(narrowed.status, 200);
    assert.equal(narrowed.body.verdict, "no_route", "no lane in the list serves the premium floor");
    assert.equal(narrowed.body.chosen_lane, null);

    down(store, "opus", "out_of_credit");
    const queued = await route(port, { task_id: "cl-2", task_type: "build", work_class: "build", candidate_lanes: ["opus", "sonnet"] });
    assert.equal(queued.body.verdict, "queue", "opus is in the list but out of credit");
    assert.equal(queued.body.chosen_lane, null);

    const docs = await route(port, { task_id: "cl-3", task_type: "build", work_class: "docs", candidate_lanes: ["sonnet"] });
    assert.equal(docs.body.chosen_lane, "sonnet", "free-form inside the list: haiku is cheaper but not sent");
    for (const response of [narrowed, queued, docs]) {
      for (const candidate of response.body.ranked_candidates) {
        assert.ok(response.body.class_policy.candidate_lanes.includes(candidate.laneId), `${candidate.laneId} is outside candidate_lanes`);
      }
    }

    const row = await decision(port, docs.body.decision_id);
    assert.deepEqual(row.candidate_lanes_sent, ["sonnet"]);
    assert.equal(row.tier_pin, null);
  });
});

test("heimdall#136: tier_pin raises the floor and is recorded on the ledger row", async () => {
  await withServer(async (port, store) => {
    const pinned = await route(port, { task_id: "pin-1", task_type: "build", work_class: "docs", tier_pin: "standard" });
    assert.equal(pinned.body.verdict, "route");
    assert.notEqual(pinned.body.chosen_lane, "haiku", "a standard pin turns off free-form's economy pick");
    assert.equal(pinned.body.class_policy.free_form, false);
    assert.equal(pinned.body.class_policy.tier_floor, "standard");
    const row = await decision(port, pinned.body.decision_id);
    assert.equal(row.tier_pin, "standard");

    down(store, "sonnet", "down");
    down(store, "opus", "down");
    const queued = await route(port, { task_id: "pin-2", task_type: "build", work_class: "docs", tier_pin: "standard" });
    assert.equal(queued.body.verdict, "queue", "a pin queues rather than drop below it");
  });
});

test("heimdall#136: invalid tier_pin and candidate_lanes are 400s", async () => {
  await withServer(async (port) => {
    const pin = await route(port, { task_id: "bad-1", task_type: "build", tier_pin: "gold" });
    assert.equal(pin.status, 400);
    assert.equal(pin.body.error, "invalid_tier_pin");
    assert.deepEqual(pin.body.allowed_tiers, ["premium", "standard", "economy"]);
    for (const candidate_lanes of [[], [""], "", 42, ["opus", 7]]) {
      const res = await route(port, { task_id: "bad-2", task_type: "build", candidate_lanes });
      assert.equal(res.status, 400, JSON.stringify(candidate_lanes));
      assert.equal(res.body.error, "invalid_candidate_lanes");
    }
  });
});

test("heimdall#136: a request without the v2 fields is routed as before, with no v2 keys in the result", async () => {
  await withServer(async (port, store) => {
    down(store, "opus", "down");
    // work_class alone doesn't turn on the class policy: build would queue under it.
    const { body } = await route(port, { task_id: "legacy-1", task_type: "build", work_class: "build" });
    assert.equal(body.verdict, "route");
    assert.ok(body.chosen_lane === "sonnet" || body.chosen_lane === "haiku", `chose ${body.chosen_lane}`);
    for (const key of ["retry_after", "retry_after_source", "downgrade_reason", "class_policy"]) {
      assert.equal(key in body, false, `${key} is a contract v2 key`);
    }
    const row = await decision(port, body.decision_id);
    assert.equal(row.tier_pin, null);
    assert.equal(row.candidate_lanes_sent, null);
    assert.equal(row.downgrade_reason, null);
  });
});
