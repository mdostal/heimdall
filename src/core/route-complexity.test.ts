// PANT-2324: complexity-aware Fable/Opus routing and weekly Fable pacing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { getRouteVerdict, getScoredRoute, useRouteLedgerPath, useRoutePolicyPath, type RouteRequest } from "./route-selector.js";
import { DEFAULT_POLICY_PATH } from "./routing/policy-loader.js";
import { LaneRegistry, type LaneDeclaration } from "./lane-registry.js";
import { StateStore } from "./state-store.js";
import type { LimitState } from "./limits.js";

useRouteLedgerPath(":memory:");

const FABLE = "claude-fable-5-2";
const OPUS = "claude-opus-5-5";

const LEVELS = `
levels:
  models:
    ${FABLE}: premium
    ${OPUS}: premium
    gpt-6-astra-high: premium
work_classes:
  planning:
    levels: [premium]
`;

/** The shipped policy with complexity_routing switched on (and optional overrides appended to its section). */
function enabledPolicy(sectionExtra = ""): string {
  const base = readFileSync(DEFAULT_POLICY_PATH, "utf8");
  assert.match(base, /complexity_routing:\n  enabled: false\n/);
  return base.replace("complexity_routing:\n  enabled: false\n", `complexity_routing:\n  enabled: true\n${sectionExtra}`);
}

function withPolicy(text: string, fn: () => void): void {
  const path = join(mkdtempSync(join(tmpdir(), "heimdall-complexity-")), "routing-policy.yaml");
  writeFileSync(path, text, "utf8");
  useRoutePolicyPath(path);
  try {
    fn();
  } finally {
    useRoutePolicyPath(undefined);
    rmSync(dirname(path), { recursive: true, force: true });
  }
}

function subscription(lane_id: string, models: string[] = [FABLE, OPUS], priority = 0): LaneDeclaration {
  return { lane_id, provider: "claude", credential_ref: `${lane_id.toUpperCase().replace(/-/g, "_")}_TOKEN`, model: models[0], models: models.map((id) => ({ id })), priority };
}

const CODEX: LaneDeclaration = { lane_id: "codex", provider: "codex", credential_ref: "CODEX_TOKEN", model: "gpt-6-astra-high", priority: 10 };

function scenario(lanes: LaneDeclaration[], fn: (registry: LaneRegistry, store: StateStore) => void): void {
  const registry = new LaneRegistry(lanes, { resolve: () => "secret" });
  const store = new StateStore(":memory:");
  try {
    for (const lane of lanes) {
      store.recordStatus({ lane_id: lane.lane_id, status: "up", reset_at: null, reason: null, signal_source: "active_probe", observed_at: new Date().toISOString() });
    }
    fn(registry, store);
  } finally {
    store.close();
  }
}

function limit(store: StateStore, laneId: string, model: string, state: LimitState, usedPercent: number | null, resetsInHours: number | null): string | null {
  const resetsAt = resetsInHours === null ? null : new Date(Date.now() + resetsInHours * 3_600_000).toISOString();
  store.recordLimit(
    laneId,
    { kind: `weekly_model:${model}`, scope: "model", model, state, used_percent: usedPercent, resets_at: resetsAt, reason: null },
    "active_probe",
    new Date().toISOString(),
  );
  return resetsAt;
}

let taskSeq = 0;
function route(registry: LaneRegistry, store: StateStore, request: Omit<RouteRequest, "task_id">) {
  return getScoredRoute({ task_id: `cx-${++taskSeq}`, ...request }, registry, store);
}

for (const [label, levels] of [["no levels", ""], ["with levels", LEVELS]] as const) {
  test(`complexity routing (${label}): planning, review and complex build route Fable; standard build routes Opus`, () => {
    withPolicy(enabledPolicy() + levels, () => {
      scenario([subscription("sub"), CODEX], (registry, store) => {
        for (const request of [
          { task_type: "planning" as const },
          { task_type: "review" as const },
          { task_type: "planning" as const, complexity: "complex" as const },
          { task_type: "build" as const, complexity: "complex" as const },
        ]) {
          const result = route(registry, store, request);
          assert.equal(result.verdict, "route", JSON.stringify(request));
          assert.equal(result.chosen_lane, "sub");
          assert.equal(result.model, FABLE);
          assert.equal(result.preferred_model, FABLE);
          assert.equal(result.model_swap, null);
          assert.equal(result.complexity, request.complexity ?? "standard");
          assert.equal(result.model_selection?.reason, "preferred");
          assert.equal(result.model_selection?.model, FABLE);
        }
        for (const request of [{ task_type: "build" as const }, { task_type: "build" as const, complexity: "standard" as const }]) {
          const result = route(registry, store, request);
          assert.equal(result.chosen_lane, "sub");
          assert.equal(result.model, OPUS);
          assert.equal(result.preferred_model, OPUS);
          assert.equal(result.model_swap, null);
          assert.equal(result.complexity, "standard");
          assert.deepEqual(
            { reason: result.model_selection?.reason, desired: result.model_selection?.desired_model, pace: result.model_selection?.fable_pace },
            { reason: "preferred", desired: OPUS, pace: null },
          );
        }
      });
    });
  });

  test(`complexity routing (${label}): Fable exhausted falls back to Opus with the limit as cause`, () => {
    withPolicy(enabledPolicy() + levels, () => {
      scenario([subscription("sub"), CODEX], (registry, store) => {
        const resetsAt = limit(store, "sub", FABLE, "exhausted", 100, 30);
        const result = route(registry, store, { task_type: "build", complexity: "complex" });
        assert.equal(result.verdict, "route");
        assert.equal(result.chosen_lane, "sub");
        assert.equal(result.model, OPUS);
        assert.equal(result.preferred_model, FABLE);
        assert.equal(result.model_selection?.reason, "fable_exhausted");
        assert.equal(result.model_swap?.cause.type, "limit");
        assert.equal(result.model_swap?.cause.preferred_available_at, resetsAt);
        assert.equal(result.model_swap?.cause.limits[0]?.kind, `weekly_model:${FABLE}`);
      });
    });
  });

  test(`complexity routing (${label}): Fable over weekly pace falls back to Opus; within pace stays on Fable`, () => {
    withPolicy(enabledPolicy() + levels, () => {
      scenario([subscription("sub"), CODEX], (registry, store) => {
        // One day into the week (resets in 144h) with 60% spent: over the ~19% curve.
        limit(store, "sub", FABLE, "available", 60, 144);
        const over = route(registry, store, { task_type: "review" });
        assert.equal(over.model, OPUS);
        assert.equal(over.preferred_model, FABLE);
        assert.equal(over.model_selection?.reason, "fable_over_pace");
        assert.equal(over.model_selection?.fable_pace?.over_pace, true);
        assert.equal(over.model_swap?.cause.type, "pacing");
        assert.equal(over.model_swap?.cause.pace?.used_percent, 60);

        limit(store, "sub", FABLE, "available", 10, 144);
        const within = route(registry, store, { task_type: "review" });
        assert.equal(within.model, FABLE);
        assert.equal(within.model_selection?.fable_pace?.over_pace, false);
        assert.equal(within.model_selection?.fable_pace?.basis, "paced");
      });
    });
  });

  test(`complexity routing (${label}): used_percent null falls back to exhausted-only detection`, () => {
    withPolicy(enabledPolicy() + levels, () => {
      scenario([subscription("sub"), CODEX], (registry, store) => {
        limit(store, "sub", FABLE, "available", null, 144);
        const unknown = route(registry, store, { task_type: "planning" });
        assert.equal(unknown.model, FABLE);
        assert.equal(unknown.model_selection?.fable_pace?.basis, "used_percent_unknown");

        limit(store, "sub", FABLE, "exhausted", null, 144);
        const exhausted = route(registry, store, { task_type: "planning" });
        assert.equal(exhausted.model, OPUS);
        assert.equal(exhausted.model_selection?.reason, "fable_exhausted");
      });
    });
  });

  test(`complexity routing (${label}): Fable and Opus both exhausted is a queue with resets_at, never a lower lane`, () => {
    withPolicy(enabledPolicy() + levels, () => {
      scenario([subscription("sub"), CODEX], (registry, store) => {
        limit(store, "sub", FABLE, "exhausted", 100, 30);
        const opusReset = limit(store, "sub", OPUS, "exhausted", 100, 20);
        for (const request of [{ task_type: "build" as const, complexity: "complex" as const }, { task_type: "build" as const }, { task_type: "planning" as const }]) {
          const result = route(registry, store, request);
          assert.equal(result.verdict, "queue", JSON.stringify(request));
          assert.equal(result.chosen_lane, null);
          assert.equal(result.model, null);
          assert.equal(result.resets_at, opusReset);
          assert.equal(result.model_selection?.model, null);
          assert.ok(result.level_withheld.some((entry) => entry.lane_id === "codex"));
        }
        const verdict = getRouteVerdict("build", registry, store, { complexity: "complex" });
        assert.equal(verdict.verdict, "queue");
        if (verdict.verdict === "queue") {
          assert.equal(verdict.resets_at, opusReset);
          assert.equal(verdict.complexity, "complex");
        }
      });
    });
  });
}

test("complexity routing: Fable on another account is used before falling back to Opus", () => {
  withPolicy(enabledPolicy(), () => {
    scenario([subscription("sub-a", [FABLE, OPUS], 5), subscription("sub-b", [FABLE, OPUS], 0)], (registry, store) => {
      limit(store, "sub-a", FABLE, "exhausted", 100, 30);
      const result = route(registry, store, { task_type: "build", complexity: "complex" });
      assert.equal(result.chosen_lane, "sub-b");
      assert.equal(result.model, FABLE);
      assert.equal(result.model_selection?.reason, "preferred");
      assert.deepEqual(result.ranked_candidates.map((c) => c.laneId), ["sub-b"]);
    });
  });
});

test("complexity routing: subscription lanes go ahead of paid lanes for the Opus fallback", () => {
  withPolicy(enabledPolicy("  paid_lanes: [api-opus]\n").replace(/\n  paid_lanes: \[\]\n/, "\n"), () => {
    scenario([subscription("api-opus", [OPUS], 10), subscription("sub", [FABLE, OPUS], 0)], (registry, store) => {
      limit(store, "sub", FABLE, "exhausted", 100, 30);
      const result = route(registry, store, { task_type: "build", complexity: "complex" });
      assert.equal(result.chosen_lane, "sub");
      assert.equal(result.model, OPUS);
      assert.equal(result.model_selection?.subscriptions_preferred, true);

      limit(store, "sub", OPUS, "exhausted", 100, 30);
      const paid = route(registry, store, { task_type: "build", complexity: "complex" });
      assert.equal(paid.chosen_lane, "api-opus");
      assert.equal(paid.model, OPUS);
    });
  });
});

test("complexity routing: off in the shipped policy, and a work class it doesn't list is routed as before", () => {
  withPolicy(readFileSync(DEFAULT_POLICY_PATH, "utf8"), () => {
    scenario([subscription("sub")], (registry, store) => {
      const result = route(registry, store, { task_type: "build", complexity: "complex" });
      assert.equal(result.model, FABLE);
      assert.equal(result.complexity, "complex");
      assert.equal(result.model_selection, null);
    });
  });
  withPolicy(enabledPolicy(), () => {
    scenario([subscription("sub", [OPUS, FABLE])], (registry, store) => {
      const result = route(registry, store, { task_type: "build", work_class: "release", complexity: "complex" });
      assert.equal(result.model, OPUS);
      assert.equal(result.model_selection, null);
    });
  });
});
