// PANT-2325: model-mix report aggregation and the ledger columns it reads.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { buildModelMixReport, classifyModel, parseReportDays, renderModelMixReport } from "./model-mix-report.js";
import { RouteLedger, type ModelMixRow } from "./route-ledger.js";

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";
const NOW = new Date("2026-12-12T12:00:00.000Z");
const OPTIONS = { now: NOW, days: 7, fableModel: FABLE, opusModel: OPUS };

let seq = 0;
function row(overrides: Partial<ModelMixRow>): ModelMixRow {
  return {
    decision_id: `d-${++seq}`,
    recorded_at: "2026-12-11T00:00:00.000Z",
    result: "lane",
    chosen_lane: "sub",
    verdict: "route",
    complexity: "standard",
    work_class: "build",
    model: OPUS,
    desired_model: OPUS,
    model_reason: "preferred",
    fallback_type: null,
    workspace: "pantheon",
    ...overrides,
  };
}

test("model-mix: an empty window reports zeros, null shares and no events", () => {
  const report = buildModelMixReport([], OPTIONS);
  assert.equal(report.window.days, 7);
  assert.equal(report.window.until, NOW.toISOString());
  assert.equal(report.window.since, "2026-12-05T12:00:00.000Z");
  assert.equal(report.totals.total, 0);
  assert.equal(report.totals.fable_share, null);
  assert.equal(report.totals.opus_share, null);
  assert.deepEqual(report.by_work_class, []);
  assert.deepEqual(report.by_lane, []);
  assert.equal(report.limit_hits.count, 0);
  assert.deepEqual(report.limit_hits.events, []);
  assert.equal(report.pacing_fallbacks.count, 0);
  assert.deepEqual(report.fallback_reasons, {});
  assert.match(renderModelMixReport(report), /TOTAL\s+total=0/);
});

test("model-mix: counts Fable vs Opus by work class and complexity with shares", () => {
  const rows = [
    row({ work_class: "planning", model: FABLE, desired_model: FABLE }),
    row({ work_class: "review", model: FABLE, desired_model: FABLE }),
    row({ work_class: "build", complexity: "complex", model: FABLE, desired_model: FABLE }),
    row({ work_class: "build", complexity: "standard", model: OPUS }),
    row({ work_class: "build", complexity: "standard", model: OPUS, chosen_lane: "paid", workspace: "firefly-events" }),
  ];
  const report = buildModelMixReport(rows, OPTIONS);
  assert.equal(report.totals.total, 5);
  assert.equal(report.totals.fable, 3);
  assert.equal(report.totals.opus, 2);
  assert.equal(report.totals.fable_share, 0.6);
  assert.equal(report.totals.opus_share, 0.4);

  const build = report.by_work_class.find((g) => g.work_class === "build")!;
  assert.deepEqual([build.total, build.fable, build.opus], [3, 1, 2]);
  const buildComplex = report.by_work_class_complexity.find((g) => g.work_class === "build" && g.complexity === "complex")!;
  assert.deepEqual([buildComplex.fable, buildComplex.opus, buildComplex.fable_share], [1, 0, 1]);
  const standard = report.by_complexity.find((g) => g.complexity === "standard")!;
  assert.deepEqual([standard.fable, standard.opus], [2, 2]);

  assert.deepEqual(report.by_lane.map((g) => [g.lane_id, g.total]), [["sub", 4], ["paid", 1]]);
  assert.deepEqual(report.by_workspace.map((g) => [g.workspace, g.total]), [["pantheon", 4], ["firefly-events", 1]]);
});

test("model-mix: unknown complexity, missing columns and other models never count as Fable or Opus", () => {
  const legacy = row({ verdict: null, complexity: null, work_class: null, model: null, desired_model: null, model_reason: null, workspace: null });
  const weird = row({ complexity: "huge", model: "gpt-6-astra-high", desired_model: "gpt-6-astra-high", model_reason: null });
  const legacyNoRoute = row({ result: "no_route", chosen_lane: null, verdict: null, complexity: null, model: null, desired_model: null, model_reason: null });
  const report = buildModelMixReport([legacy, weird, legacyNoRoute], OPTIONS);
  assert.equal(report.totals.total, 3);
  assert.equal(report.totals.fable + report.totals.opus, 0);
  assert.equal(report.totals.unknown, 1);
  assert.equal(report.totals.other, 1);
  assert.equal(report.totals.no_route, 1);
  assert.equal(report.totals.fable_share, null);
  const unknown = report.by_complexity.find((g) => g.complexity === "unknown")!;
  assert.equal(unknown.total, 3);
  assert.ok(report.by_work_class.some((g) => g.work_class === "unknown"));
  assert.ok(report.by_workspace.some((g) => g.workspace === "unknown"));
  assert.ok(report.by_lane.some((g) => g.lane_id === "(none)"));
  assert.equal(report.limit_hits.count, 0, "a legacy no_route is not a limit hit");
});

test("model-mix: mixed fallbacks split into limit hits, pacing fallbacks and queues with timestamps", () => {
  const rows = [
    row({ recorded_at: "2026-12-07T00:00:00.000Z", work_class: "review", model: OPUS, desired_model: FABLE, model_reason: "fable_exhausted", fallback_type: "limit" }),
    row({ recorded_at: "2026-12-08T00:00:00.000Z", complexity: "complex", model: OPUS, desired_model: FABLE, model_reason: "fable_over_pace", fallback_type: "pacing" }),
    row({ recorded_at: "2026-12-09T00:00:00.000Z", complexity: "complex", model: OPUS, desired_model: FABLE, model_reason: "fable_over_pace", fallback_type: "pacing" }),
    row({ recorded_at: "2026-12-10T00:00:00.000Z", result: "no_route", chosen_lane: null, verdict: "queue", complexity: "complex", model: null, desired_model: FABLE, model_reason: "fable_exhausted" }),
    // A level-gate swap away from Opus on its limit (no complexity routing).
    row({ recorded_at: "2026-12-11T00:00:00.000Z", model: "claude-sonnet-5-5", desired_model: OPUS, model_reason: null, fallback_type: "limit" }),
    row({ recorded_at: "2026-12-11T06:00:00.000Z", model: OPUS, desired_model: FABLE, model_reason: "fable_disabled", fallback_type: "model_disabled" }),
  ];
  const report = buildModelMixReport(rows, OPTIONS);

  assert.equal(report.limit_hits.count, 3);
  assert.deepEqual(report.limit_hits.by_kind, { fallback: 2, queue: 1 });
  assert.deepEqual(report.limit_hits.by_model, { fable: 2, opus: 1, other: 0, unknown: 0 });
  assert.deepEqual(
    report.limit_hits.events.map((e) => [e.at, e.kind, e.blocked_model, e.model]),
    [
      ["2026-12-11T00:00:00.000Z", "fallback", "opus", "claude-sonnet-5-5"],
      ["2026-12-10T00:00:00.000Z", "queue", "fable", null],
      ["2026-12-07T00:00:00.000Z", "fallback", "fable", OPUS],
    ],
  );

  assert.equal(report.pacing_fallbacks.count, 2);
  assert.deepEqual(report.pacing_fallbacks.events.map((e) => e.at), ["2026-12-09T00:00:00.000Z", "2026-12-08T00:00:00.000Z"]);
  assert.deepEqual(report.fallback_reasons, { fable_exhausted: 1, fable_over_pace: 2, limit: 1, fable_disabled: 1 });
  assert.equal(report.totals.queued, 1);
  assert.equal(report.totals.opus, 4);
});

test("model-mix: rows outside the window are dropped and events are capped, counts are not", () => {
  const rows = [
    row({ recorded_at: "2026-12-05T11:59:59.999Z" }),
    row({ recorded_at: "2026-12-12T12:00:00.000Z" }),
    ...Array.from({ length: 5 }, (_, i) => row({ recorded_at: `2026-12-1${i % 2}T0${i}:00:00.000Z`, model_reason: "fable_over_pace", fallback_type: "pacing", desired_model: FABLE })),
  ];
  const report = buildModelMixReport(rows, { ...OPTIONS, eventLimit: 2 });
  assert.equal(report.totals.total, 5);
  assert.equal(report.pacing_fallbacks.count, 5);
  assert.equal(report.pacing_fallbacks.events.length, 2);
});

test("model-mix: classifyModel prefers policy ids, then names", () => {
  assert.equal(classifyModel(FABLE, FABLE, OPUS), "fable");
  assert.equal(classifyModel("claude-fable-6", null, null), "fable");
  assert.equal(classifyModel("claude-opus-4-7", FABLE, OPUS), "opus");
  assert.equal(classifyModel("gpt-6", FABLE, OPUS), "other");
  assert.equal(classifyModel(null, FABLE, OPUS), "none");
});

test("model-mix: parseReportDays", () => {
  assert.equal(parseReportDays(null), 7);
  assert.equal(parseReportDays(""), 7);
  assert.equal(parseReportDays("30"), 30);
  for (const bad of ["0", "-1", "91", "1.5", "week"]) assert.equal(parseReportDays(bad), null, bad);
});

test("route ledger: migrates an old routing_decisions table and annotates decisions", () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`CREATE TABLE routing_decisions (
    decision_id TEXT PRIMARY KEY, request_summary TEXT NOT NULL, candidate_scores TEXT NOT NULL,
    result TEXT NOT NULL, chosen_lane TEXT, policy_version TEXT NOT NULL, heuristic TEXT NOT NULL,
    experiment_arm TEXT, recorded_at TEXT NOT NULL)`);
  db.exec(`INSERT INTO routing_decisions VALUES ('old', '{}', '[]', 'lane', 'sub', 'v1', 'weighted_scoring', NULL, '2026-12-10T00:00:00.000Z')`);
  const ledger = new RouteLedger({ database: db });
  ledger.recordDecision({ decisionId: "new", requestSummary: { task_type: "build" }, candidateScores: [], result: "lane", chosenLane: "sub", policyVersion: "v1", heuristic: "weighted_scoring", recordedAt: "2026-12-11T00:00:00.000Z" });
  assert.equal(
    ledger.recordModelSelection({ decisionId: "new", verdict: "route", complexity: "complex", work_class: "build", model: OPUS, desired_model: FABLE, model_reason: "fable_over_pace", fallback_type: "pacing", workspace: "pantheon" }),
    true,
  );
  assert.equal(
    ledger.recordModelSelection({ decisionId: "missing", verdict: "route", complexity: null, work_class: null, model: null, desired_model: null, model_reason: null, fallback_type: null, workspace: null }),
    false,
  );
  const rows = ledger.listModelMixRows("2026-12-01T00:00:00.000Z", "2026-12-12T00:00:00.000Z");
  assert.deepEqual(rows.map((r) => [r.decision_id, r.complexity, r.model, r.fallback_type, r.workspace]), [
    ["old", null, null, null, null],
    ["new", "complex", OPUS, "pacing", "pantheon"],
  ]);
  // A second open of the migrated table is a no-op.
  new RouteLedger({ database: db });
  db.close();
});
