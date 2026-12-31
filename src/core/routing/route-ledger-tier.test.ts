// PANT-2956 (heimdall#138): the tier summary on the route ledger.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RouteLedger, type RecordRouteDecisionInput } from "./route-ledger.js";

// The routing_decisions/routing_outcomes schema as it shipped before PANT-2325 and PANT-2956.
const ORIGINAL_SCHEMA = `
CREATE TABLE routing_decisions (
  decision_id TEXT PRIMARY KEY,
  request_summary TEXT NOT NULL,
  candidate_scores TEXT NOT NULL,
  result TEXT NOT NULL CHECK (result IN ('lane','no_route')),
  chosen_lane TEXT,
  policy_version TEXT NOT NULL,
  heuristic TEXT NOT NULL,
  experiment_arm TEXT,
  recorded_at TEXT NOT NULL
);
CREATE TABLE routing_outcomes (
  decision_id TEXT PRIMARY KEY REFERENCES routing_decisions(decision_id) ON DELETE CASCADE,
  outcome TEXT,
  actual_cost REAL,
  metadata TEXT NOT NULL,
  reported_at TEXT NOT NULL
);
CREATE INDEX idx_routing_decisions_recorded_at ON routing_decisions(recorded_at DESC);
`;

function decision(decisionId: string, recordedAt: string, overrides: Partial<RecordRouteDecisionInput> = {}): RecordRouteDecisionInput {
  return {
    decisionId,
    requestSummary: { task_type: "build" },
    candidateScores: [],
    result: "lane",
    chosenLane: "opus",
    policyVersion: "v1",
    heuristic: "weighted_scoring",
    recordedAt,
    ...overrides,
  };
}

test("PANT-2956: an existing ledger migrates in place; old rows and outcomes survive with the new fields null", () => {
  const dir = mkdtempSync(join(tmpdir(), "heimdall-ledger-tier-"));
  const path = join(dir, "heimdall.db");
  try {
    const old = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    old.exec(ORIGINAL_SCHEMA);
    old.exec(`INSERT INTO routing_decisions VALUES ('old', '{"task_type":"build"}', '[]', 'lane', 'opus', 'v1', 'weighted_scoring', NULL, '2026-12-01T00:00:00.000Z')`);
    old.exec(`INSERT INTO routing_outcomes VALUES ('old', 'success', 0.5, '{}', '2026-12-01T00:05:00.000Z')`);
    old.close();

    const ledger = new RouteLedger(path);
    const [row] = ledger.listRoutingDecisions({ limit: 10 }).decisions;
    assert.equal(row.decision_id, "old");
    assert.equal(row.result, "lane");
    assert.equal(row.task_type, "build");
    for (const field of [
      "verdict", "work_class", "priority", "tier_pin", "tier_requested", "tier_served", "downgrade_reason",
      "queued_since", "wait_ms", "attempt", "candidate_lanes_sent", "candidate_lanes_after_tier", "policy_hash",
    ] as const) {
      assert.equal(row[field], null, field);
    }
    // The rebuild ran with foreign keys off: the outcome was not cascade-deleted.
    assert.equal(ledger.getDecision("old")?.outcome?.outcome, "success");
    assert.equal(ledger.getDecision("old")?.outcome?.attributed, false);
    assert.equal(ledger.getDecision("old")?.outcome?.dispatchedLane, null);

    // The widened CHECK accepts queue; an unknown result is still rejected.
    ledger.recordDecision(decision("queued", "2026-12-02T00:00:00.000Z", { result: "queue", chosenLane: null, policyHash: "abc" }));
    assert.equal(ledger.getDecision("queued")?.result, "queue");
    assert.throws(() => ledger.recordDecision(decision("bad", "2026-12-02T00:00:00.000Z", { result: "maybe" as never })), /CHECK/);
    ledger.close();

    // A second open is a no-op, and foreign keys are back on (cascade still works).
    const reopened = new RouteLedger(path);
    assert.equal(reopened.listRoutingDecisions({ limit: 10 }).decisions.length, 2);
    reopened.close();
    const raw = new DatabaseSync(path, { enableForeignKeyConstraints: true });
    const sql = (raw.prepare(`SELECT sql FROM sqlite_master WHERE name = 'routing_decisions'`).get() as { sql: string }).sql;
    assert.match(sql, /'lane','no_route','queue'/);
    assert.ok(raw.prepare(`SELECT name FROM sqlite_master WHERE name = 'idx_routing_decisions_recorded_at'`).get());
    raw.exec(`DELETE FROM routing_decisions WHERE decision_id = 'old'`);
    assert.equal((raw.prepare(`SELECT COUNT(*) AS n FROM routing_outcomes`).get() as { n: number }).n, 0);
    raw.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("PANT-2956: sensitive-key redaction still applies to the request summary after migration", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(ORIGINAL_SCHEMA);
  const ledger = new RouteLedger({ database: db });
  ledger.recordDecision(
    decision("d", "2026-12-02T00:00:00.000Z", {
      requestSummary: { task_type: "build", constraints: { prompt: "raw prompt secret", api_key: "sk-123", work_class: "build" } },
    }),
  );
  const persisted = (db.prepare(`SELECT request_summary FROM routing_decisions WHERE decision_id = 'd'`).get() as { request_summary: string }).request_summary;
  assert.doesNotMatch(persisted, /raw prompt secret|sk-123/);
  assert.deepEqual(JSON.parse(persisted), { task_type: "build", constraints: { work_class: "build" } });
  db.close();
});

test("PANT-2956: recordTierSummary, filters and paging on listRoutingDecisions", () => {
  const ledger = new RouteLedger(":memory:");
  for (let i = 0; i < 5; i++) {
    const id = `d${i}`;
    ledger.recordDecision(decision(id, `2026-12-0${i + 1}T00:00:00.000Z`));
    ledger.recordTierSummary({
      decisionId: id,
      priority: i % 2 === 0 ? "p0" : "p2",
      tier_requested: "premium",
      tier_served: "premium",
      queued_since: "2026-11-30T23:59:00.000Z",
      wait_ms: 60_000,
      attempt: 1,
      candidate_lanes_after_tier: ["opus"],
    });
  }
  assert.equal(ledger.recordTierSummary({ decisionId: "missing" }), false);

  const p0 = ledger.listRoutingDecisions({ priority: "p0", limit: 2 });
  assert.deepEqual(p0.decisions.map((d) => d.decision_id), ["d4", "d2"]);
  assert.deepEqual(p0.decisions[0].candidate_lanes_after_tier, ["opus"]);
  assert.equal(p0.decisions[0].wait_ms, 60_000);
  assert.ok(p0.next_cursor);
  const next = ledger.listRoutingDecisions({ priority: "p0", limit: 2, cursor: p0.next_cursor });
  assert.deepEqual(next.decisions.map((d) => d.decision_id), ["d0"]);
  assert.equal(next.next_cursor, null);

  assert.deepEqual(ledger.listRoutingDecisions({ since: "2026-12-04T00:00:00.000Z", limit: 10 }).decisions.map((d) => d.decision_id), ["d4", "d3"]);
  assert.equal(ledger.listRoutingDecisions({ work_class: "build", limit: 10 }).decisions.length, 0, "work_class is unset on these rows");
  assert.throws(() => ledger.listRoutingDecisions({ limit: 10, cursor: "not-a-cursor" }), RangeError);
  ledger.close();
});

test("PANT-2956: verdict counts, premium wait histogram and starved counts", () => {
  const ledger = new RouteLedger(":memory:");
  // A legacy row: no verdict column value, result lane -> verdict route.
  ledger.recordDecision(decision("legacy", "2026-12-01T00:00:00.000Z"));
  ledger.recordDecision(decision("routed", "2026-12-01T00:01:00.000Z"));
  ledger.recordModelSelection({ decisionId: "routed", verdict: "route", complexity: null, work_class: "build", model: null, desired_model: null, model_reason: null, fallback_type: null, workspace: null });
  ledger.recordTierSummary({ decisionId: "routed", priority: "p0", tier_requested: "premium", tier_served: "premium", wait_ms: 90_000 });
  ledger.recordDecision(decision("queued", "2026-12-01T00:02:00.000Z", { result: "queue", chosenLane: null }));
  ledger.recordModelSelection({ decisionId: "queued", verdict: "queue", complexity: null, work_class: "build", model: null, desired_model: null, model_reason: null, fallback_type: null, workspace: null });
  ledger.recordTierSummary({ decisionId: "queued", priority: "p0", tier_requested: "premium", wait_ms: 5_000 });

  assert.deepEqual(
    ledger.getVerdictCounts().map((row) => ({ ...row })),
    [
      { work_class: "build", priority: "p0", verdict: "queue", tier_served: "none", count: 1 },
      { work_class: "build", priority: "p0", verdict: "route", tier_served: "premium", count: 1 },
      { work_class: "none", priority: "none", verdict: "route", tier_served: "none", count: 1 },
    ],
  );

  const [histogram] = ledger.getPremiumWaitHistograms([60, 120]);
  assert.deepEqual(histogram, { priority: "p0", buckets: [{ le: 60, count: 0 }, { le: 120, count: 1 }], sum: 90, count: 1 });
  assert.deepEqual(ledger.getPremiumStarvedCounts().map((row) => ({ ...row })), [{ priority: "p0", count: 1 }]);
  ledger.close();
});
