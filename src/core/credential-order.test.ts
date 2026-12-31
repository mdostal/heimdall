// PANT-4768: one run asks which credential pays for it; the policy's credential_order decides.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getScoredRoute, reportRouteOutcome, useRouteLedgerPath, useRoutePolicyPath, type RouteRequest } from "./route-selector.js";
import { DEFAULT_POLICY_PATH, PolicyLoader, PolicyValidationError } from "./routing/policy-loader.js";
import { LaneRegistry, type LaneDeclaration } from "./lane-registry.js";
import { StateStore } from "./state-store.js";

useRouteLedgerPath(":memory:");

const ORDER = ["claude@ffevents", "claude-api@ffevents", "claude-api@mathew.dostal", "claude-api@me.mdostal"];
const OPUS = "claude-opus-5-6";
const RESET = new Date(Date.now() + 24 * 3_600_000).toISOString();
const LATER = new Date(Date.now() + 48 * 3_600_000).toISOString();
const basePolicy = readFileSync(DEFAULT_POLICY_PATH, "utf8");

function lane(lane_id: string, extra: Partial<LaneDeclaration> = {}): LaneDeclaration {
  return { lane_id, provider: "claude", credential_ref: `provider=anthropic,project=${lane_id}`, model: "claude-opus-5-5", models: [{ id: "claude-opus-5-5" }], ...extra };
}

type Set = (laneId: string, status: "up" | "down" | "out_of_credit", reset?: string | null) => void;

function scenario(fn: (ask: (extra?: Partial<RouteRequest>) => ReturnType<typeof getScoredRoute>, set: Set, store: StateStore) => void, order = ORDER, lanes = ORDER.map((id) => lane(id))): void {
  const path = join(mkdtempSync(join(tmpdir(), "heimdall-credential-")), "routing-policy.yaml");
  writeFileSync(path, `${basePolicy}\ncredential_order:\n  claude: ${JSON.stringify(order)}\n`, "utf8");
  useRoutePolicyPath(path);
  const registry = new LaneRegistry(lanes, { resolve: (ref) => (ref.endsWith("claude@mathew.dostal") ? "sk-ant-oat01-personal" : "secret-value") });
  const store = new StateStore(":memory:");
  const set: Set = (lane_id, status, reset_at = null) =>
    store.recordStatus({ lane_id, status, reset_at, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
  try {
    for (const { lane_id } of lanes) set(lane_id, "up");
    fn((extra = {}) => getScoredRoute({ task_id: "T-1", task_type: "build", credential_for: "claude", model: OPUS, ...extra }, registry, store), set, store);
  } finally {
    store.close();
    useRoutePolicyPath(undefined);
    rmSync(dirname(path), { recursive: true, force: true });
  }
}

test("a healthy subscription pays, and the answer carries its reference but never the secret", () => {
  scenario((ask) => {
    const result = ask();
    assert.equal(result.verdict, "route");
    assert.equal(result.chosen_lane, "claude@ffevents");
    assert.equal(result.credential_ref, "provider=anthropic,project=claude@ffevents");
    assert.equal(result.model, OPUS);
    assert.ok(result.decision_id);
    assert.ok(!JSON.stringify(result).includes("secret-value"));
  });
});

test("used up: the API lanes pay in policy order, then the subscription returns by itself", () => {
  scenario((ask, set) => {
    set("claude@ffevents", "out_of_credit", RESET);
    assert.equal(ask().chosen_lane, "claude-api@ffevents");
    set("claude-api@ffevents", "out_of_credit");
    assert.equal(ask().chosen_lane, "claude-api@mathew.dostal");
    set("claude-api@mathew.dostal", "out_of_credit");
    assert.equal(ask().chosen_lane, "claude-api@me.mdostal");
    set("claude@ffevents", "up");
    assert.equal(ask().chosen_lane, "claude@ffevents");
  });
});

test("all down: queued until the earliest known reset, with no lane and no credential", () => {
  scenario((ask, set) => {
    set("claude@ffevents", "out_of_credit", RESET);
    set("claude-api@ffevents", "out_of_credit");
    set("claude-api@mathew.dostal", "down");
    set("claude-api@me.mdostal", "out_of_credit", LATER);
    const result = ask();
    assert.equal(result.verdict, "queue");
    assert.equal(result.resets_at, RESET);
    assert.equal(result.chosen_lane, null);
    assert.equal(result.credential_ref, null);
  });
});

test("an operator's disabled lane, a lane missing from the registry and one with no order are never chosen", () => {
  scenario((ask, _set, store) => {
    store.setManualOverride("claude@ffevents", "disabled");
    assert.equal(ask().chosen_lane, "claude-api@ffevents");
    assert.equal(ask({ credential_for: "codex" }).verdict, "queue");
    assert.equal(ask({ credential_for: "constructor" }).verdict, "queue");
  }, ["claude@nowhere", ...ORDER]);
});

test("a personal subscription in the order stays off while it isn't lending", () => {
  scenario((ask) => assert.equal(ask().chosen_lane, "claude-api@ffevents"),
    ["claude@mathew.dostal", "claude-api@ffevents"],
    [lane("claude@mathew.dostal"), lane("claude-api@ffevents")]);
});

test("a limit on the requested model skips the lane for that model only", () => {
  scenario((ask, _set, store) => {
    store.recordLimit("claude@ffevents", { kind: `weekly_model:${OPUS}`, scope: "model", model: OPUS, state: "exhausted", used_percent: 100, resets_at: RESET, reason: null }, "active_probe", new Date().toISOString());
    assert.equal(ask().chosen_lane, "claude-api@ffevents");
    assert.equal(ask({ model: "claude-sonnet-5-6" }).chosen_lane, "claude@ffevents");
  });
});

test("the decision takes an outcome for the lane that paid", () => {
  scenario((ask) => {
    const { decision_id } = ask();
    assert.deepEqual(reportRouteOutcome({ decisionId: decision_id!, outcome: "failure", dispatchedLane: "claude@ffevents" }), { ok: true });
  });
});

test("a request without credential_for keeps its response shape", () => {
  scenario((ask) => assert.ok(!("credential_ref" in ask({ credential_for: undefined }))));
});

test("credential_order is validated", () => {
  const load = (extra: string) => {
    const path = join(mkdtempSync(join(tmpdir(), "heimdall-credential-")), "routing-policy.yaml");
    writeFileSync(path, `${basePolicy}\n${extra}\n`, "utf8");
    try {
      return PolicyLoader.load(path);
    } finally {
      rmSync(dirname(path), { recursive: true, force: true });
    }
  };
  assert.deepEqual(load("").credential_order, {});
  for (const bad of ["[]", "{claude: x}", '{claude: [""]}', "{claude: [a, a]}"]) {
    assert.throws(() => load(`credential_order: ${bad}`), PolicyValidationError, bad);
  }
});
