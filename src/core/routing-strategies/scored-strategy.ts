// The "scored" routing strategy (hdl-rr-03) — implements the widened
// RoutingStrategy interface (hdl-rr-02) around dev's originally-standalone
// RouteSelector.select() glue (weighted candidate scoring + deterministic
// A/B experiment arms + generated rationale + a decision ledger). Ported
// unchanged: scorer.ts, policy-loader.ts, experiment-assigner.ts,
// rationale-generator.ts, route-ledger.ts.
//
// Policy and RouteLedger are constructed lazily and held for the instance's
// lifetime — mirrors RoundRobinStrategy's module-level-singleton precedent
// (registry.ts creates one strategy instance per process, so this only
// loads the policy file / opens the ledger DB connection once).

import { createHash, randomUUID } from "node:crypto";
import type { Lane } from "../lane-registry.js";
import { getLaneHeadroom } from "../headroom.js";
import { resolveDefaultDbPath, type StateStore } from "../state-store.js";
import { assignExperimentArm } from "../routing/experiment-assigner.js";
import { PolicyLoader, type CostPreference, type Policy } from "../routing/policy-loader.js";
import { generateRationale } from "../routing/rationale-generator.js";
import { RouteLedger } from "../routing/route-ledger.js";
import {
  rankCandidates,
  scoreCandidate,
  type LaneHealth,
  type Policy as ScoringPolicy,
} from "../routing/scorer.js";
import type { RouteSelectionContext, RouteSelectionResult, RoutingStrategy } from "./types.js";

// scorer.ts's cost_preference vocabulary predates PolicyLoader's and was
// never reconciled with it (COST_PREFERENCES in policy-loader.ts is
// "quality"/"balanced"/"economy"; scorer.ts checks "performance"/"cost").
// Bridged here rather than changing either already-tested module — carried
// forward from dev's original RouteSelector class unchanged.
const COST_PREFERENCE_TO_SCORER: Record<CostPreference, ScoringPolicy["cost_preference"]> = {
  quality: "performance",
  balanced: "balanced",
  economy: "cost",
};

export interface ScoredStrategyOptions {
  policyPath?: string;
  ledgerPath?: string;
  now?: () => Date;
  generateDecisionId?: () => string;
}

// hdl-bp-01: resolves the manual-or-default headroom/cost_tier for one
// candidate lane. A StateStore manual value (set via POST
// /lanes/:laneId/headroom or /cost-tier) wins over the LaneRegistry
// env-var-parsed default when set — same operator-value-wins-over-default
// precedence manual_override already establishes elsewhere in this
// codebase. null (unset) falls through to lane.headroom/lane.cost_tier,
// byte-identical to pre-hdl-bp-01 behavior.
// PANT-2107: headroom is now the effective value from getLaneHeadroom() —
// inferred from provider-reported limits when any live limit reports usage,
// else the manual-or-default value above.
function toLaneHealth(lane: Lane, store: StateStore, now: Date): LaneHealth {
  return {
    lane_id: lane.lane_id,
    provider: lane.provider,
    headroom: getLaneHeadroom(lane, store, now).effective_headroom,
    cost_tier: store.getManualCostTier(lane.lane_id) ?? lane.cost_tier,
  };
}

export class ScoredStrategy implements RoutingStrategy {
  readonly name = "scored";

  private readonly options: ScoredStrategyOptions;
  private policy: Policy | null = null;
  private ledger: RouteLedger | null = null;
  private policyHash: string | null = null;

  constructor(options: ScoredStrategyOptions = {}) {
    this.options = options;
  }

  private getPolicy(): Policy {
    if (!this.policy) {
      this.policy = PolicyLoader.load(this.options.policyPath);
      // PANT-2956: `version` is hand-maintained; the hash tells two edits of one version apart in the ledger.
      this.policyHash = createHash("sha256").update(JSON.stringify(this.policy)).digest("hex").slice(0, 16);
    }
    return this.policy;
  }

  // heimdall#96: the same file StateStore opens (resolveDefaultDbPath), so
  // decisions and outcomes survive a restart and the CLI, MCP and dashboard
  // processes all read one ledger. It used to fall back to ":memory:".
  private getLedger(): RouteLedger {
    if (!this.ledger) {
      this.ledger = new RouteLedger(this.options.ledgerPath ?? resolveDefaultDbPath());
    }
    return this.ledger;
  }

  /** Re-points the ledger at `path` (closing any open connection); composeService() uses it to share its StateStore's DB file. */
  useLedgerPath(path: string): void {
    this.closeLedger();
    this.options.ledgerPath = path;
  }

  /** Re-points the routing policy at `path` (undefined = the default path); the next selectRoute() reloads it. */
  usePolicyPath(path: string | undefined): void {
    this.options.policyPath = path;
    this.policy = null;
    this.policyHash = null;
  }

  /** Closes the ledger connection; the next call reopens it lazily at the same path. */
  closeLedger(): void {
    this.ledger?.close();
    this.ledger = null;
  }

  /** The lane a recorded decision routed to, or null for an unknown or no_route decision. */
  getChosenLane(decisionId: string): string | null {
    return this.getLedger().getDecision(decisionId)?.chosenLane ?? null;
  }

  /** hdl-ot-03: exposes the same ledger connection selectRoute() already writes to — GET /metrics reads through this, no second connection opened. */
  getDecisionCounts(): ReturnType<RouteLedger["getDecisionCounts"]> {
    return this.getLedger().getDecisionCounts();
  }

  /** hdl-rof-01: same connection reuse as getDecisionCounts() — reportOutcome() writes to the exact ledger row selectRoute() created. */
  reportOutcome(input: Parameters<RouteLedger["reportOutcome"]>[0]): boolean {
    return this.getLedger().reportOutcome(input);
  }

  /** heimdall#142 slice 4: logs a model swap or swap-back on the same ledger connection decisions use. */
  recordModelSwapEvent(input: Parameters<RouteLedger["recordModelSwapEvent"]>[0]): void {
    this.getLedger().recordModelSwapEvent(input);
  }

  /** PANT-2325: annotates a decision with its routed model, complexity and fallback reason. */
  recordModelSelection(input: Parameters<RouteLedger["recordModelSelection"]>[0]): boolean {
    return this.getLedger().recordModelSelection(input);
  }

  /** PANT-2956: writes a decision's tier summary on the same ledger connection. */
  recordTierSummary(input: Parameters<RouteLedger["recordTierSummary"]>[0]): boolean {
    return this.getLedger().recordTierSummary(input);
  }

  /** PANT-2956: GET /routing-decisions. */
  listRoutingDecisions(query: Parameters<RouteLedger["listRoutingDecisions"]>[0]): ReturnType<RouteLedger["listRoutingDecisions"]> {
    return this.getLedger().listRoutingDecisions(query);
  }

  /** PANT-2956: the three GET /metrics routing-tier series, read on one connection. */
  getTierMetrics(): {
    verdicts: ReturnType<RouteLedger["getVerdictCounts"]>;
    premiumWait: ReturnType<RouteLedger["getPremiumWaitHistograms"]>;
    premiumStarved: ReturnType<RouteLedger["getPremiumStarvedCounts"]>;
  } {
    const ledger = this.getLedger();
    return {
      verdicts: ledger.getVerdictCounts(),
      premiumWait: ledger.getPremiumWaitHistograms(),
      premiumStarved: ledger.getPremiumStarvedCounts(),
    };
  }

  /** PANT-2325: the decisions the weekly model-mix report aggregates. */
  listModelMixRows(sinceIso: string, untilIso: string): ReturnType<RouteLedger["listModelMixRows"]> {
    return this.getLedger().listModelMixRows(sinceIso, untilIso);
  }

  /** heimdall#142 slice 4: the most recent swaps and swap-backs, newest first. */
  listModelSwapEvents(limit?: number): ReturnType<RouteLedger["listModelSwapEvents"]> {
    return this.getLedger().listModelSwapEvents(limit);
  }

  selectRoute({ taskType, candidates, taskId, store, excludedLanes = [], levelGate, levelWithheld = [], modelSwaps = [], queued = false, ignoreHeadroomFloor = false }: RouteSelectionContext): RouteSelectionResult {
    const policy = this.getPolicy();
    const now = this.options.now ?? (() => new Date());
    const generateDecisionId = this.options.generateDecisionId ?? randomUUID;

    const decisionId = generateDecisionId();
    const experimentArm = policy.experiments.enabled
      ? assignExperimentArm(taskId ?? randomUUID(), policy.experiments)
      : null;

    const scoringPolicy: ScoringPolicy = {
      task_type_weights: policy.task_type_weights,
      headroom_floor: policy.headroom_floor,
      cost_preference: COST_PREFERENCE_TO_SCORER[policy.cost_preference],
    };

    const lanesById = new Map(candidates.map((lane) => [lane.lane_id, lane]));
    const scoredAt = now();
    const laneHealth = candidates.map((lane) => toLaneHealth(lane, store, scoredAt));
    // hdl-bp-01: the headroom_floor gate below reads laneHealthById (the
    // resolved manual-or-default value), not the raw candidate Lane's
    // env-var-only headroom — otherwise a live manual_headroom edit would
    // score correctly but still be gated on the stale default.
    const laneHealthById = new Map(laneHealth.map((lane) => [lane.lane_id, lane]));
    const ranked = rankCandidates(laneHealth.map((lane) => scoreCandidate(lane, { task_type: taskType }, scoringPolicy)));
    const chosenScore =
      ranked.find(
        (candidate) => ignoreHeadroomFloor || (laneHealthById.get(candidate.lane_id)?.headroom ?? -Infinity) >= policy.headroom_floor,
      ) ?? null;
    const chosenLane = chosenScore ? (lanesById.get(chosenScore.lane_id) ?? null) : null;

    // heimdall#123: a withheld lane never reaches `ranked`, so without this
    // the rationale would read as if it had simply not been registered.
    const withheldText = excludedLanes.length > 0 ? ` Withheld by policy excluded_lanes: ${excludedLanes.join(", ")}.` : "";
    // heimdall#142 slice 3: the level gate, likewise, or a queue would read
    // as a missing lane rather than a floor that held.
    const levelsText = levelGate ? ` Work class ${levelGate.work_class} allows ${levelGate.allowed_levels.join(", ")}.` : "";
    const levelWithheldText =
      levelWithheld.length > 0
        ? ` Withheld by level gate: ${levelWithheld.map((entry) => `${entry.lane_id} (${entry.reason})`).join(", ")}.`
        : "";
    const noRouteText =
      levelGate && candidates.length === 0
        ? `No ${levelGate.allowed_levels.join("/")} model is available; queued until ${levelGate.resets_at ?? "an unknown reset"}, never routed to a lower level.`
        : `No candidate lane meets the headroom floor (${policy.headroom_floor}); no route chosen.`;
    // heimdall#142 slice 4: say when the chosen lane routes a swapped model, and why.
    const chosenSwap = chosenScore ? modelSwaps.find((swap) => swap.lane_id === chosenScore.lane_id) : undefined;
    const swapText = chosenSwap
      ? ` Model swapped on ${chosenSwap.lane_id}: ${chosenSwap.preferred_model} -> ${chosenSwap.model} (${chosenSwap.cause}; preferred back ${chosenSwap.preferred_available_at ?? "at an unknown time"}).`
      : "";
    const rationale =
      (chosenScore ? generateRationale(chosenScore, ranked) : noRouteText) + swapText + levelsText + withheldText + levelWithheldText;
    const constraints = {
      ...(excludedLanes.length > 0 ? { excluded_lanes: [...excludedLanes] } : {}),
      ...(levelGate
        ? {
            work_class: levelGate.work_class,
            allowed_levels: [...levelGate.allowed_levels],
            ...(levelWithheld.length > 0 ? { level_withheld: levelWithheld.map((entry) => ({ ...entry })) } : {}),
            ...(modelSwaps.length > 0 ? { model_swaps: modelSwaps.map((entry) => ({ ...entry })) } : {}),
          }
        : {}),
    };

    try {
      this.getLedger().recordDecision({
        decisionId,
        requestSummary: {
          task_type: taskType,
          ...(Object.keys(constraints).length > 0 ? { constraints } : {}),
        },
        candidateScores: ranked,
        result: chosenScore ? "lane" : queued ? "queue" : "no_route",
        chosenLane: chosenScore?.lane_id ?? null,
        policyVersion: policy.version,
        heuristic: "weighted_scoring",
        experimentArm,
        policyHash: this.policyHash,
        recordedAt: now().toISOString(),
      });
    } catch (error) {
      // hdl-rr-03 (carried from dev's rs-05 design decision): routing is
      // critical-path — losing the audit record is bad, but blocking a
      // route decision on ledger I/O is worse.
      console.error(`ScoredStrategy: failed to record decision ${decisionId} to ledger`, error);
    }

    return {
      lane: chosenLane,
      detail: {
        rationale,
        decisionId,
        experimentArm: experimentArm ?? undefined,
        rankedCandidates: ranked.map((candidate) => ({ laneId: candidate.lane_id, score: candidate.score })),
        policyVersion: policy.version,
        excludedLanes,
      },
    };
  }
}
