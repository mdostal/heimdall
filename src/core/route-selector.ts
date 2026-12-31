import { permitsDispatch, subscription } from "./lending.js";
import { requestProbe } from "./probe-triggers.js";
import { existsSync } from "node:fs";
import type { Lane, LaneRegistry } from "./lane-registry.js";
import type { StateStore } from "./state-store.js";
import { createRoutingStrategyRegistry, DEFAULT_ROUTING_STRATEGY_NAME } from "./routing-strategies/registry.js";
import { ScoredStrategy } from "./routing-strategies/scored-strategy.js";
import { resolveLaneModel } from "./model-catalog.js";
import { TASK_TYPES, type TaskType, parseTaskType } from "./task-type.js";
import type { JsonValue } from "./routing/route-ledger.js";
import type { RouteSelectionDetail } from "./routing-strategies/types.js";
import { DEFAULT_MAX_USAGE_POLICY, DEFAULT_POLICY_PATH, PolicyLoader, PolicyValidationError, type MaxUsagePolicy } from "./routing/policy-loader.js";
import {
  allowedLevels,
  LevelConfigError,
  LEVELS,
  resolveLevel,
  validateLaneTiers,
  type Level,
  type LevelPolicy,
} from "./routing/levels.js";
import { blockingLimits, getLaneModels, getModelUsability } from "./lane-models.js";
import { describeCause, planLaneModel, recordSwapState, type ModelSwap, type ModelSwapCause } from "./model-swap.js";
import {
  DEFAULT_COMPLEXITY,
  desiredModel,
  judgeFablePace,
  type Complexity,
  type ComplexityRoutingPolicy,
  type FablePace,
} from "./routing/complexity.js";
import { buildModelMixReport, DEFAULT_REPORT_DAYS, reportWindow, type ModelMixReport } from "./routing/model-mix-report.js";
import { isTier, resolveClassPolicy, type ClassPolicy, type ResolvedClassPolicy, type Tier } from "./routing/class-policy.js";
import { applyClassRouting, raiseFloor, type RetryAfterSource, type TieredLane } from "./routing/class-routing.js";
import { getLaneTier } from "./lane-tier.js";

export { TASK_TYPES, type TaskType, parseTaskType };

export interface AvailableRoute {
  multica_runtime_id?: string;
  runtime: string;
  model: string;
  "token-ref": string;
  lane_id: string;
  task_type: TaskType;
  headroom: true;
  /** hdl-mcr-01 — true when `model` isn't the lane's raw declared
   * HEIMDALL_LANE_N_MODEL, because the model-catalog (hdl-model-catalog)
   * found it disabled or gone and substituted the newest enabled
   * alternative instead. Never silent — GET /lanes still reports the raw
   * declared value unchanged for any caller that needs it. */
  model_substituted: boolean;
  /** hdl-rr-02 — populated only when the active strategy's selectRoute()
   * returns a `detail` (today, only the "scored" strategy does); absent
   * for priority/round-robin/off, exactly as before this field existed. */
  rationale?: string;
  decision_id?: string;
  experiment_arm?: string;
  ranked_candidates?: ReadonlyArray<{ laneId: string; score: number }>;
  policy_version?: string;
  /** heimdall#123 — lanes the policy's excluded_lanes withheld from this
   * decision; present only when at least one was withheld. */
  excluded_lanes?: readonly string[];
  /** heimdall#142 slice 3 — present only when the policy configures levels:
   * the routed model's level, the work class it was judged under, the
   * levels that class allows, and any lane withheld by the level gate. */
  level?: Level;
  work_class?: string;
  allowed_levels?: readonly Level[];
  level_withheld?: readonly LevelWithheldLane[];
  /** heimdall#142 slice 4 — present only on a swap: the lane's preferred
   * model (what it returns to by itself), while `model` above is the one to
   * dispatch with now. */
  preferred_model?: string;
  model_swap?: ModelSwap;
  /** heimdall#142 slice 5 — present only when the routed lane is in max-usage mode. */
  max_usage?: true;
  /** heimdall#142 slice 5 — present only when work was steered to max-usage lanes ahead of others. */
  max_usage_preferred?: true;
  /** PANT-2324 — present only when complexity routing judged this decision. */
  complexity?: Complexity;
  model_selection?: ModelSelection;
}

/**
 * PANT-2324 — why a complexity-routed decision dispatches the model it does.
 * - `preferred`: the work class's model for this complexity was usable.
 * - `fable_over_pace`: Fable was usable but ahead of its weekly pace on every lane serving it.
 * - `fable_exhausted`: an exhausted limit blocked Fable on every lane serving it.
 * - `fable_disabled`: the operator turned Fable off on every lane serving it.
 * - `fable_not_served`: no candidate lane serves Fable.
 */
export type ModelSelectionReason = "preferred" | "fable_over_pace" | "fable_exhausted" | "fable_disabled" | "fable_not_served";

export interface ModelSelection {
  work_class: string;
  complexity: Complexity;
  /** The model the work class prefers at this complexity. */
  desired_model: string;
  /** The model to dispatch with; null on a queue. */
  model: string | null;
  reason: ModelSelectionReason;
  /** Fable's allowance against the pace curve on the chosen lane (or, with no lane, the first lane serving Fable); null when Fable wasn't considered. */
  fable_pace: FablePace | null;
  /** True when the candidates were narrowed to subscription lanes ahead of paid ones. */
  subscriptions_preferred: boolean;
}

/** heimdall#142 slice 3 — why the level gate withheld a lane. */
export type LevelWithheldReason =
  /** The routed model's level isn't one the work class allows (e.g. standard for build). */
  | "level_not_allowed"
  /** No config binds the routed model to a level; unbound is never treated as premium. */
  | "unbound"
  /** The operator turned the routed model off (slice 2 toggle). */
  | "model_disabled"
  /** An exhausted limit blocks the routed model (slice 1 limits). */
  | "model_unavailable"
  /** PANT-2324: the lane serves neither the Fable nor the Opus model complexity routing needs. */
  | "model_not_served";

export interface LevelWithheldLane {
  lane_id: string;
  model: string;
  level: Level | null;
  reason: LevelWithheldReason;
  /** When the blocking limits reset, for model_unavailable; else null. */
  available_at: string | null;
}

/** heimdall#142 slice 3 — the level gate a decision ran under. */
export interface LevelGate {
  work_class: string;
  allowed_levels: readonly Level[];
  /** True when the premium floor for code work applies. */
  floor: boolean;
}

// hdl-rs-02: one module-level registry, created once for the process
// lifetime — matters specifically for RoundRobinStrategy, whose rotation
// state must persist ACROSS requests to actually rotate (a fresh registry
// per call would reset the cursor every time). Mirrors RUNTIME_PRIORITY's
// own pre-hdl-rs-02 module-level-const lifetime.
const routingStrategies = createRoutingStrategyRegistry();

// hdl-rs-03: the settings key the active strategy is persisted under, and
// the read-side resolution (default when unset) — the write side
// (validating + persisting an operator-chosen name) lives in
// http-server.ts's setRoutingStrategy, alongside the other shared mutation
// functions (setLaneOverride/setLaneResetAt/addLane).
export const ROUTING_STRATEGY_SETTING_KEY = "routing_strategy";

export function getRoutingStrategyNames(): string[] {
  return Object.keys(routingStrategies);
}

export function getActiveRoutingStrategyName(store: StateStore): string {
  const stored = store.getSetting(ROUTING_STRATEGY_SETTING_KEY);
  return stored && routingStrategies[stored] ? stored : DEFAULT_ROUTING_STRATEGY_NAME;
}

// heimdall#123: the policy file is also where lane exclusions live, and they
// apply under every strategy, not only "scored". Held here rather than read
// through a ScoredStrategy so priority/round-robin routing needs no scored
// instance. Cached after the first good load, like ScoredStrategy's own
// policy; useRoutePolicyPath() resets it.
let routePolicyPath: string | undefined;
// heimdall#142 slice 3: the level bindings live in the same file and are
// cached alongside the exclusions.
interface RoutePolicyFilters {
  excluded: ReadonlySet<string>;
  /** PANT-4768 — the policy's credential_order. */
  credentialOrder: Readonly<Record<string, readonly string[]>>;
  levels: LevelPolicy | null;
  /** heimdall#142 slice 4 — the policy's model_swap.enabled. */
  swap: boolean;
  /** heimdall#142 slice 5 — the policy's max_usage section (defaults when absent). */
  maxUsage: MaxUsagePolicy;
  /** PANT-2324 — the policy's complexity_routing section when present and enabled. */
  complexity: ComplexityRoutingPolicy | null;
  /** heimdall#136 — the policy 1.1 class sections; null for a 1.0 file or no file. */
  classPolicy: ClassPolicy | null;
}
let cachedFilters: RoutePolicyFilters | null = null;

// No policy file means no exclusions were configured, so routing proceeds
// exactly as before this existed (priority/round-robin never needed the
// file). A file that exists but doesn't validate throws
// PolicyValidationError: the operator's exclusions can't be read, so every
// strategy fails closed (503) instead of possibly routing to an excluded
// lane.
// The same holds for levels: no file means no level routing, and an invalid
// `levels` / `work_classes` section fails closed.
function getRoutePolicyFilters(): RoutePolicyFilters {
  if (cachedFilters) return cachedFilters;
  const path = routePolicyPath ?? DEFAULT_POLICY_PATH;
  if (!existsSync(path)) return { excluded: new Set(), credentialOrder: {}, levels: null, swap: false, maxUsage: { ...DEFAULT_MAX_USAGE_POLICY }, complexity: null, classPolicy: null };
  const policy = PolicyLoader.load(path);
  cachedFilters = {
    excluded: new Set(policy.excluded_lanes),
    credentialOrder: policy.credential_order,
    levels: policy.levels,
    swap: policy.model_swap.enabled,
    maxUsage: policy.max_usage,
    complexity: policy.complexity_routing?.enabled ? policy.complexity_routing : null,
    classPolicy: policy.class_policy ?? null,
  };
  return cachedFilters;
}

/**
 * heimdall#142 slice 5 — the max_usage policy and whether level routing is
 * configured (max usage only acts with levels, like model swap, because
 * without level bindings Heimdall can't tell a premium model from a lower
 * one). Throws PolicyValidationError for an invalid policy file.
 */
export function getMaxUsagePolicy(): { policy: MaxUsagePolicy; levelsConfigured: boolean } {
  const filters = getRoutePolicyFilters();
  return { policy: filters.maxUsage, levelsConfigured: filters.levels !== null };
}

/**
 * heimdall#142 slice 6 — the level bindings for reporting (status view,
 * premium-unavailable alerts). Never throws: an invalid policy file reports
 * `invalid` with its message, so a status read still answers.
 */
export function getLevelPolicyState(): {
  policy: LevelPolicy | null;
  state: "configured" | "not_configured" | "invalid";
  error: string | null;
  excluded: ReadonlySet<string>;
} {
  try {
    const { levels, excluded } = getRoutePolicyFilters();
    return { policy: levels, state: levels ? "configured" : "not_configured", error: null, excluded };
  } catch (error) {
    if (error instanceof PolicyValidationError) return { policy: null, state: "invalid", error: error.message, excluded: new Set() };
    throw error;
  }
}

interface RoutingCandidates {
  candidates: Lane[];
  /** Lanes that passed every other filter but are in the policy's excluded_lanes. */
  excludedLanes: string[];
  /** null when the policy configures no levels. */
  levelGate: LevelGate | null;
  /** Lanes that passed every other filter but the level gate withheld. */
  levelWithheld: LevelWithheldLane[];
  /** Level of each candidate's routed model (only when levelGate is set). */
  candidateLevels: Map<string, Level>;
  /** Earliest time a lane at an allowed level could become routable, when any reported one. */
  queueResetsAt: string | null;
  /** heimdall#142 slice 4 — candidates routing a model other than their preferred one. */
  swaps: Map<string, ModelSwap>;
  /** heimdall#142 slice 5 — lanes with max usage on (whether or not they are candidates). */
  maxUsageLanes: string[];
  /** heimdall#142 slice 5 — true when candidates were narrowed to max-usage lanes (prefer_account). */
  maxUsagePreferred: boolean;
  /** PANT-2324 — set when complexity routing judged the decision. */
  complexity: ComplexityOutcome | null;
}

/** PANT-2324 — what complexity routing decided for one request. */
interface ComplexityOutcome {
  complexity: Complexity;
  work_class: string;
  desired_model: string;
  /** The model the remaining candidates dispatch with; null when none can (a queue). */
  model: string | null;
  reason: ModelSelectionReason;
  /** Fable's pace per lane that serves it (candidates only). */
  fablePace: Map<string, FablePace>;
  /** Per candidate: the cause to report when `model` isn't `desired_model`. */
  fallbackCauses: Map<string, ModelSwapCause>;
  subscriptionsPreferred: boolean;
}

export interface RouteOptions {
  /** heimdall#142 slice 3 — the work class to judge levels under; defaults to the task type. */
  workClass?: string;
  /** PANT-2324 — the request's complexity; defaults to standard. */
  complexity?: Complexity;
  now?: Date;
  /**
   * PANT-3819: lanes this one decision must not pick (the chat endpoint's
   * already-tried lanes, and lanes that can't serve the request). They are
   * left out before every other filter, as if they had no credential.
   */
  excludeLanes?: ReadonlySet<string>;
}

// hdl-rr-03: shared candidacy filtering — used by both getAvailableRoute
// (active-strategy-driven) and getScoredRoute (always-scored, bypasses the
// active-strategy setting). One definition of "which lanes are even
// eligible to be routed to" for every routing surface.
function getRoutingCandidates(
  registry: LaneRegistry,
  store: StateStore,
  taskType: TaskType,
  options: RouteOptions = {},
): RoutingCandidates {
  for (const lane of registry.list()) {
    store.upsertLane({
      lane_id: lane.lane_id,
      provider: lane.provider,
      credential_ref: lane.credential_ref,
    });
  }

  const statuses = new Map(store.getAllCurrentStatuses().map((status) => [status.lane_id, status]));
  // hdl-rs-01: manual_override gates routing candidacy the SAME way it
  // already gates Multica actuation (MulticaControlAdapter.reconcile) —
  // "disabled" blocks a lane from being routed to no matter its sensed
  // status; "enabled" forces it in even if sensed status isn't "up";
  // unset (null) is byte-identical to pre-hdl-rs-01 behavior.
  const statusAllows = (lane: Lane): boolean => {
    const override = store.getManualOverride(lane.lane_id);
    if (override === "disabled") return false;
    if (override === "enabled") return true;
    return statuses.get(lane.lane_id)?.status === "up";
  };
  const now = options.now ?? new Date();
  const credentialed = registry.list().filter((lane) =>
    !options.excludeLanes?.has(lane.lane_id) &&
    (lane.credential !== null || subscription(lane) === "personal") &&
    permitsDispatch(store, lane, now));
  const eligible = credentialed.filter(statusAllows);

  // heimdall#123: applied after status, so it wins over a manual "enabled"
  // override too — an excluded lane is never a candidate, and a decision
  // with no other candidate is "no route", never a fallback to the excluded
  // lane.
  const { excluded, levels, swap: swapEnabled, maxUsage: maxUsagePolicy, complexity: complexityPolicy } = getRoutePolicyFilters();
  const notExcluded = eligible.filter((lane) => !excluded.has(lane.lane_id));
  const excludedLanes = eligible.filter((lane) => excluded.has(lane.lane_id)).map((lane) => lane.lane_id);
  if (!levels) {
    // heimdall#142 slice 5: max usage needs levels, like swap; without them
    // routing is exactly as before.
    const routing: RoutingCandidates = {
      candidates: notExcluded, excludedLanes, levelGate: null, levelWithheld: [], candidateLevels: new Map(),
      queueResetsAt: null, swaps: new Map(), maxUsageLanes: [], maxUsagePreferred: false, complexity: null,
    };
    if (complexityPolicy) applyComplexityRouting(routing, complexityPolicy, null, null, store, taskType, options, options.now ?? new Date());
    return routing;
  }

  // heimdall#142 slice 3: the level gate, applied last, so like
  // excluded_lanes it wins over a manual "enabled" override. A lane is a
  // candidate only when the model it would route (after any catalog
  // substitution) is bound to a level the work class allows, is switched on
  // and isn't blocked by an exhausted limit. A decision left with no
  // candidate is a queue, never a step down to a lower level.
  try {
    validateLaneTiers(registry.list());
  } catch (error) {
    if (error instanceof LevelConfigError) throw new PolicyValidationError(error.message);
    throw error;
  }
  // heimdall#142 slice 5: lanes the operator put in max-usage mode (unexpired).
  const maxUsageLanes = new Set(store.getLaneMaxUsage(undefined, now).map((row) => row.lane_id));
  const gate = allowedLevels(levels, taskType, options.workClass);
  const levelGate: LevelGate = { work_class: gate.work_class, allowed_levels: gate.levels, floor: gate.floor };
  const candidates: Lane[] = [];
  const levelWithheld: LevelWithheldLane[] = [];
  const candidateLevels = new Map<string, Level>();
  const swaps = new Map<string, ModelSwap>();
  let queueResetsAt: string | null = null;
  const noteReset = (at: string | null): void => {
    if (at !== null && Date.parse(at) > now.getTime() && (queueResetsAt === null || Date.parse(at) < Date.parse(queueResetsAt))) {
      queueResetsAt = at;
    }
  };

  for (const lane of credentialed) {
    if (excluded.has(lane.lane_id) || store.getManualOverride(lane.lane_id) === "disabled") continue;
    const routable = statusAllows(lane);
    const { model } = resolveLaneModel(lane, store, now);
    const { level } = resolveLevel(levels, lane, model);
    const withhold = (reason: LevelWithheldReason, availableAt: string | null = null): void => {
      if (routable) levelWithheld.push({ lane_id: lane.lane_id, model, level, reason, available_at: availableAt });
    };
    if (level === null) {
      withhold("unbound");
      continue;
    }
    if (!gate.levels.includes(level)) {
      withhold("level_not_allowed");
      continue;
    }
    const usability = getModelUsability(lane, model, store, now);
    let swap: ModelSwap | null = null;
    if (!usability.enabled || !usability.available) {
      // heimdall#142 slice 4: the same account may serve another model at
      // this level. Swap to it rather than withholding the lane; never to a
      // lower level (see model-swap.ts).
      // heimdall#142 slice 5: a max-usage lane works through its premium
      // models even when the policy turns swap off.
      const plan = swapEnabled || maxUsageLanes.has(lane.lane_id) ? planLaneModel(lane, model, level, usability, gate.levels, levels, store, now) : null;
      swap = plan?.swap ?? null;
      if (!swap) {
        for (const at of plan?.alternatives_available_at ?? []) noteReset(at);
        if (!usability.enabled) {
          withhold("model_disabled");
        } else {
          noteReset(usability.available_at);
          withhold("model_unavailable", usability.available_at);
        }
        continue;
      }
    }
    if (!routable) {
      noteReset(store.getManualResetAt(lane.lane_id) ?? statuses.get(lane.lane_id)?.reset_at ?? null);
      continue;
    }
    // A transition (swap, or swap-back to the preferred model) is logged
    // once, whichever routing surface observes it first.
    recordSwapState(store, recordSwapEvent, lane, model, swap, swap === null, now);
    candidates.push(lane);
    candidateLevels.set(lane.lane_id, swap ? swap.level : level);
    if (swap) swaps.set(lane.lane_id, swap);
  }

  const routing: RoutingCandidates = {
    candidates,
    excludedLanes,
    levelGate,
    levelWithheld,
    candidateLevels,
    queueResetsAt,
    swaps,
    maxUsageLanes: [...maxUsageLanes].filter((laneId) => registry.get(laneId) !== undefined).sort(),
    maxUsagePreferred: false,
    complexity: null,
  };
  // PANT-2324: complexity routing narrows the candidates to the lanes that
  // can run the chosen model before max usage picks among them.
  if (complexityPolicy) applyComplexityRouting(routing, complexityPolicy, levels, gate.levels, store, taskType, options, now);

  // heimdall#142 slice 5: with prefer_account, work goes to the max-usage
  // accounts first while any of them has a usable model at an allowed level.
  // When none does, the other lanes route as if max usage were off.
  const preferred = maxUsagePolicy.prefer_account ? routing.candidates.filter((lane) => maxUsageLanes.has(lane.lane_id)) : [];
  routing.maxUsagePreferred = preferred.length > 0 && preferred.length < routing.candidates.length;
  if (routing.maxUsagePreferred) routing.candidates = preferred;
  return routing;
}

/**
 * PANT-4768 — which lane's credential pays for one run whose CLI (and usually
 * model) is already decided. The policy's credential_order is strict: the
 * first lane that can take the run wins, so the subscription is used whenever
 * it has room and takes over again by itself after its reset. Work-class
 * levels and scoring don't apply; lending rules, operator switches, sensed
 * status, excluded_lanes and model limits all do.
 */
function getCredentialCandidates(
  registry: LaneRegistry,
  store: StateStore,
  provider: string,
  model: string | undefined,
  now: Date,
): RoutingCandidates {
  const { excluded, credentialOrder } = getRoutePolicyFilters();
  const statuses = new Map(store.getAllCurrentStatuses().map((status) => [status.lane_id, status]));
  const order = Object.hasOwn(credentialOrder, provider) ? credentialOrder[provider]! : [];
  const lanes = order.map((id) => registry.get(id)).filter((lane): lane is Lane => lane !== null);
  for (const { lane_id, provider: laneProvider, credential_ref } of lanes) store.upsertLane({ lane_id, provider: laneProvider, credential_ref });
  const routing: RoutingCandidates = {
    candidates: [], excludedLanes: lanes.filter((lane) => excluded.has(lane.lane_id)).map((lane) => lane.lane_id),
    levelGate: null, levelWithheld: [], candidateLevels: new Map(), queueResetsAt: null, swaps: new Map(),
    maxUsageLanes: [], maxUsagePreferred: false, complexity: null,
  };
  for (const lane of lanes) {
    if (excluded.has(lane.lane_id) || lane.credential === null || !permitsDispatch(store, lane, now)) continue;
    const override = store.getManualOverride(lane.lane_id);
    if (override === "disabled") continue;
    const status = statuses.get(lane.lane_id);
    if (override !== "enabled" && status?.status !== "up") {
      noteQueueReset(routing, store.getManualResetAt(lane.lane_id) ?? status?.reset_at ?? null, now);
      continue;
    }
    if (model !== undefined) {
      const usability = getModelUsability(lane, model, store, now);
      if (!usability.enabled || !usability.available) {
        if (usability.enabled) noteQueueReset(routing, usability.available_at, now);
        continue;
      }
    }
    routing.candidates = [lane];
    break;
  }
  return routing;
}

interface LaneModelState {
  served: boolean;
  enabled: boolean;
  available: boolean;
  available_at: string | null;
  /** False when levels are configured and the model's level isn't one the work class allows. */
  levelAllowed: boolean;
}

/**
 * PANT-2324 — complexity-aware Fable/Opus selection, applied to the
 * candidates every other gate already passed. The work class (default: the
 * task type) and complexity name the desired model. Fable routes only where
 * it is served, usable, and within its weekly pace; otherwise every lane
 * that can run Opus is the candidate set, so a spent Fable allowance falls
 * back to Opus and never below. Subscription lanes go ahead of the policy's
 * paid_lanes at each step. With neither model runnable the candidates are
 * empty and the verdict is a queue with the earliest known reset.
 * A work class the policy doesn't list is left untouched.
 */
function applyComplexityRouting(
  routing: RoutingCandidates,
  policy: ComplexityRoutingPolicy,
  levels: LevelPolicy | null,
  allowed: readonly Level[] | null,
  store: StateStore,
  taskType: TaskType,
  options: RouteOptions,
  now: Date,
): void {
  const workClass = routing.levelGate?.work_class ?? options.workClass ?? taskType;
  const complexity = options.complexity ?? DEFAULT_COMPLEXITY;
  const desired = desiredModel(policy, workClass, complexity);
  if (!desired) return;

  const stateOf = (lane: Lane, model: string): LaneModelState => {
    const served = getLaneModels(lane, store, now).some((entry) => entry.model_id === model) || resolveLaneModel(lane, store, now).model === model;
    const usability = getModelUsability(lane, model, store, now);
    const level = levels ? resolveLevel(levels, lane, model).level : null;
    return {
      served,
      enabled: usability.enabled,
      available: usability.available,
      available_at: usability.available_at,
      levelAllowed: !levels || (level !== null && (allowed ?? []).includes(level)),
    };
  };
  const runnable = (state: LaneModelState): boolean => state.served && state.levelAllowed && state.enabled && state.available;
  const subscriptionFirst = (lanes: Lane[]): { lanes: Lane[]; preferred: boolean } => {
    const subscriptions = lanes.filter((lane) => !policy.paid_lanes.includes(lane.lane_id));
    return subscriptions.length > 0 && subscriptions.length < lanes.length ? { lanes: subscriptions, preferred: true } : { lanes, preferred: false };
  };

  const fableLanes: Lane[] = [];
  const opusLanes: Lane[] = [];
  const fablePace = new Map<string, FablePace>();
  const fableStates = new Map<string, LaneModelState>();
  const opusStates = new Map<string, LaneModelState>();
  for (const lane of routing.candidates) {
    const opus = stateOf(lane, policy.opus_model);
    opusStates.set(lane.lane_id, opus);
    if (runnable(opus)) opusLanes.push(lane);
    if (desired.choice !== "fable") continue;
    const fable = stateOf(lane, policy.fable_model);
    fableStates.set(lane.lane_id, fable);
    if (!fable.served || !fable.levelAllowed) continue;
    const limit = store.getLimits(lane.lane_id, now).find((entry) => entry.model === policy.fable_model);
    const pace = judgeFablePace(limit, policy.pacing, now);
    fablePace.set(lane.lane_id, pace);
    if (runnable(fable) && !pace.over_pace) fableLanes.push(lane);
  }

  let chosen: Lane[];
  let model: string | null;
  let reason: ModelSelectionReason;
  if (desired.choice === "fable" && fableLanes.length > 0) {
    chosen = fableLanes;
    model = policy.fable_model;
    reason = "preferred";
  } else {
    chosen = opusLanes;
    model = opusLanes.length > 0 ? policy.opus_model : null;
    reason = desired.choice === "opus" ? "preferred" : fableFallbackReason(fableStates, fablePace);
  }

  const fallbackCauses = new Map<string, ModelSwapCause>();
  if (model !== null && model !== desired.model) {
    for (const lane of chosen) fallbackCauses.set(lane.lane_id, fableFallbackCause(lane, fableStates.get(lane.lane_id), fablePace.get(lane.lane_id), policy, store, now));
  }

  // Lanes that can run neither the chosen model nor any fallback are
  // reported, like the level gate's withheld lanes, so a queue says why.
  const chosenIds = new Set(chosen.map((lane) => lane.lane_id));
  for (const lane of routing.candidates) {
    if (chosenIds.has(lane.lane_id)) continue;
    const opus = opusStates.get(lane.lane_id)!;
    const fable = fableStates.get(lane.lane_id);
    if (runnable(opus) || (fable && runnable(fable))) continue;
    const blocked = [opus, ...(fable ? [fable] : [])].filter((state) => state.served && state.levelAllowed);
    for (const state of blocked) {
      if (state.enabled && !state.available) noteQueueReset(routing, state.available_at, now);
    }
    const reason: LevelWithheldReason = blocked.length === 0 ? "model_not_served" : blocked.some((state) => state.enabled) ? "model_unavailable" : "model_disabled";
    const availableAt = reason === "model_unavailable" ? (blocked.find((state) => state.enabled && !state.available)?.available_at ?? null) : null;
    routing.levelWithheld.push({
      lane_id: lane.lane_id,
      model: desired.model,
      level: levels ? resolveLevel(levels, lane, desired.model).level : null,
      reason,
      available_at: availableAt,
    });
  }

  const ordered = subscriptionFirst(chosen);
  routing.candidates = ordered.lanes;
  if (model !== null && levels) {
    for (const lane of ordered.lanes) {
      const level = resolveLevel(levels, lane, model).level;
      if (level !== null) routing.candidateLevels.set(lane.lane_id, level);
    }
  }
  routing.complexity = {
    complexity,
    work_class: workClass,
    desired_model: desired.model,
    model,
    reason,
    fablePace,
    fallbackCauses,
    subscriptionsPreferred: ordered.preferred,
  };
}

function noteQueueReset(routing: RoutingCandidates, at: string | null, now: Date): void {
  if (at === null || Date.parse(at) <= now.getTime()) return;
  if (routing.queueResetsAt === null || Date.parse(at) < Date.parse(routing.queueResetsAt)) routing.queueResetsAt = at;
}

/** Why no lane routes Fable, most actionable first: pace, then exhausted, then turned off, then not served. */
function fableFallbackReason(states: Map<string, LaneModelState>, paces: Map<string, FablePace>): ModelSelectionReason {
  const serving = [...states.entries()].filter(([, state]) => state.served && state.levelAllowed);
  if (serving.length === 0) return "fable_not_served";
  if (serving.some(([laneId, state]) => state.enabled && state.available && paces.get(laneId)?.over_pace)) return "fable_over_pace";
  if (serving.some(([, state]) => state.enabled && !state.available)) return "fable_exhausted";
  return "fable_disabled";
}

function fableFallbackCause(
  lane: Lane,
  state: LaneModelState | undefined,
  pace: FablePace | undefined,
  policy: ComplexityRoutingPolicy,
  store: StateStore,
  now: Date,
): ModelSwapCause {
  const limits = store.getLimits(lane.lane_id, now);
  const toSwapLimit = (limit: (typeof limits)[number]) => ({
    kind: limit.kind,
    state: limit.state,
    used_percent: limit.used_percent,
    resets_at: limit.resets_at,
    source: limit.source,
    observed_at: limit.observed_at,
    reason: limit.reason,
  });
  const base = { toggle_reason: null, toggle_until: null };
  if (!state || !state.served || !state.levelAllowed) {
    return { type: "not_served", limits: [], ...base, preferred_available_at: null };
  }
  if (!state.enabled) {
    const toggle = store.getLaneModelToggles(lane.lane_id, now).find((entry) => entry.model_id === policy.fable_model);
    return { type: "model_disabled", limits: [], toggle_reason: toggle?.reason ?? null, toggle_until: toggle?.until ?? null, preferred_available_at: toggle?.until ?? null };
  }
  if (!state.available) {
    return { type: "limit", limits: blockingLimits(policy.fable_model, limits).map(toSwapLimit), ...base, preferred_available_at: state.available_at };
  }
  const paced = limits.filter((limit) => limit.model === policy.fable_model).map(toSwapLimit);
  return { type: "pacing", limits: paced, ...base, preferred_available_at: null, ...(pace ? { pace } : {}) };
}

function levelContext(routing: RoutingCandidates) {
  return routing.levelGate
    ? {
        levelGate: { ...routing.levelGate, resets_at: routing.queueResetsAt },
        levelWithheld: routing.levelWithheld.map(({ lane_id, reason }) => ({ lane_id, reason })),
        ...(routing.swaps.size > 0
          ? {
              modelSwaps: [...routing.swaps.values()].map((swap) => ({
                lane_id: swap.lane_id,
                preferred_model: swap.preferred_model,
                model: swap.model,
                cause: describeCause(swap.cause),
                preferred_available_at: swap.cause.preferred_available_at,
              })),
            }
          : {}),
      }
    : {};
}

/**
 * heimdall#142 slice 3 — what GET /available-route answers. `queue` means the
 * level gate left no lane: every model the work class may use is unbound,
 * off, exhausted or on a lane that's down. It carries the earliest reset
 * Heimdall knows of (null when none was reported). It is never answered by
 * stepping down a level. `no_route` is everything else that picks no lane
 * (no healthy lane at all, the "off" strategy, the scored headroom floor).
 */
export type RouteVerdict =
  | { verdict: "route"; route: AvailableRoute }
  | {
      verdict: "queue";
      task_type: TaskType;
      work_class: string;
      allowed_levels: readonly Level[];
      resets_at: string | null;
      level_withheld: readonly LevelWithheldLane[];
      excluded_lanes: readonly string[];
      /** heimdall#142 slice 5 — lanes in max-usage mode; present only when any is on. */
      max_usage_lanes?: readonly string[];
      /** PANT-2324 — present only when complexity routing judged the decision. */
      complexity?: Complexity;
      model_selection?: ModelSelection;
    }
  | { verdict: "no_route"; task_type: TaskType };

function isQueue(routing: RoutingCandidates): boolean {
  return (routing.levelGate !== null || routing.complexity !== null) && routing.candidates.length === 0;
}

export function getRouteVerdict(
  taskType: TaskType,
  registry: LaneRegistry,
  store: StateStore,
  options: RouteOptions = {},
): RouteVerdict {
  const routing = getRoutingCandidates(registry, store, taskType, options);
  const { candidates, excludedLanes, levelGate, levelWithheld } = routing;
  if (isQueue(routing)) {
    // No strategy runs: there is nothing at an allowed level to pick from,
    // and "off" declining to pick must not read as a queue.
    return {
      verdict: "queue",
      task_type: taskType,
      work_class: levelGate?.work_class ?? routing.complexity!.work_class,
      allowed_levels: levelGate?.allowed_levels ?? [],
      resets_at: routing.queueResetsAt,
      level_withheld: levelWithheld,
      excluded_lanes: excludedLanes,
      ...(routing.maxUsageLanes.length > 0 ? { max_usage_lanes: routing.maxUsageLanes } : {}),
      ...(routing.complexity ? { complexity: routing.complexity.complexity, model_selection: modelSelection(routing.complexity, null) } : {}),
    };
  }

  const strategy = routingStrategies[getActiveRoutingStrategyName(store)];
  const { lane, detail } = strategy.selectRoute({ taskType, candidates, store, excludedLanes, ...levelContext(routing) });
  if (!lane) return { verdict: "no_route", task_type: taskType };
  return { verdict: "route", route: toAvailableRoute(lane, detail, taskType, store, routing, options.now) };
}

/** The route GET /available-route returns, or null for a queue or no route (see getRouteVerdict for which). */
export function getAvailableRoute(
  taskType: TaskType,
  registry: LaneRegistry,
  store: StateStore,
  options: RouteOptions = {},
): AvailableRoute | null {
  const verdict = getRouteVerdict(taskType, registry, store, options);
  return verdict.verdict === "route" ? verdict.route : null;
}

function toAvailableRoute(
  lane: Lane,
  detail: RouteSelectionDetail | undefined,
  taskType: TaskType,
  store: StateStore,
  routing: RoutingCandidates,
  now?: Date,
): AvailableRoute {
  const { excludedLanes, levelGate, levelWithheld, candidateLevels } = routing;
  const { model: preferredModel, substituted } = resolveLaneModel(lane, store, now);
  const routed = routedModel(lane, routing, store, now);
  const swap = routed.model_swap;
  const model = routed.model!;
  if (substituted) {
    // hdl-ot-02: Heimdall's own local record — this fact previously existed
    // only as the response's model_substituted:true field for whoever
    // happened to make THIS specific call; no local history of it existed.
    store.recordTelemetryEvent("model_substitution", {
      provider: lane.provider,
      laneId: lane.lane_id,
      declaredModel: lane.model,
      effectiveModel: preferredModel,
    });
  }

  return {
    runtime: lane.provider,
    model,
    "token-ref": lane.credential_ref,
    ...(lane.multica_runtime_id ? { multica_runtime_id: lane.multica_runtime_id } : {}),
    lane_id: lane.lane_id,
    task_type: taskType,
    headroom: true,
    model_substituted: substituted,
    ...(detail?.rationale !== undefined ? { rationale: detail.rationale } : {}),
    ...(detail?.decisionId !== undefined ? { decision_id: detail.decisionId } : {}),
    ...(detail?.experimentArm !== undefined ? { experiment_arm: detail.experimentArm } : {}),
    ...(detail?.rankedCandidates !== undefined ? { ranked_candidates: detail.rankedCandidates } : {}),
    ...(detail?.policyVersion !== undefined ? { policy_version: detail.policyVersion } : {}),
    ...(excludedLanes.length > 0 ? { excluded_lanes: excludedLanes } : {}),
    ...(levelGate
      ? {
          level: candidateLevels.get(lane.lane_id)!,
          work_class: levelGate.work_class,
          allowed_levels: levelGate.allowed_levels,
          ...(levelWithheld.length > 0 ? { level_withheld: levelWithheld } : {}),
        }
      : {}),
    ...(swap ? { preferred_model: swap.preferred_model, model_swap: swap } : routing.complexity ? { preferred_model: routed.preferred_model! } : {}),
    ...(routing.maxUsageLanes.includes(lane.lane_id) ? { max_usage: true as const } : {}),
    ...(routing.maxUsagePreferred ? { max_usage_preferred: true as const } : {}),
    ...(routing.complexity ? { complexity: routing.complexity.complexity, model_selection: modelSelection(routing.complexity, lane.lane_id) } : {}),
  };
}

// hdl-rr-03: dev's original RouteResult contract, preserved for the
// backward-compatible POST /route / CLI route / MCP route_selection surfaces
// (Auriga/Minerva's existing dispatch contract per dev-assessment.md) — a
// thin reshape of RouteSelectionResult.detail, not a second implementation.
export interface RouteRequest {
  task_id: string;
  task_type: TaskType;
  estimated_cost?: number;
  /** heimdall#142 slice 3 — the work class to judge levels under; defaults to task_type. */
  work_class?: string;
  /** PANT-2324 — standard (default) or complex; picks Fable vs Opus under complexity_routing. */
  complexity?: Complexity;
  /** PANT-2325 — the workspace/board this task belongs to (e.g. pantheon, firefly-events); recorded for the model-mix report. */
  workspace?: string;
  /** PANT-2956 — p0..p3; recorded on the ledger row. heimdall#136: sending it turns on the class policy (see usesClassPolicy). */
  priority?: Priority;
  /** PANT-2956 — when the caller started waiting to dispatch this work (ISO); the ledger records the wait. */
  queued_since?: string;
  /** PANT-2956 — the caller's dispatch attempt number (1 = first); recorded on the ledger row. */
  attempt?: number;
  /** PANT-4768 — the provider whose credential_order decides; the answer is the one lane that pays for this run. */
  credential_for?: string;
  /** PANT-4768 — the model the run will use; a lane whose limit blocks it is skipped. Only read with credential_for. */
  model?: string;
  /** heimdall#136 — the ticket's tier pin: raises the floor and preferred tier to it and makes the rule queue. */
  tier_pin?: Tier;
  /** heimdall#136 — the only lanes this request may be served by; a lane outside the list is never chosen. */
  candidate_lanes?: string[];
}

/** heimdall#136: an optional tier pin. undefined when absent, null when present but not premium/standard/economy. */
export function parseTierPin(value: unknown): Tier | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return isTier(normalized) ? normalized : null;
}

/**
 * heimdall#136: an optional list of lane ids. Accepts an array of strings or
 * a comma-separated string. undefined when absent, null when present but not
 * a non-empty list of non-empty strings. Duplicates are dropped.
 */
export function parseCandidateLanes(value: unknown): string[] | undefined | null {
  if (value === undefined || value === null) return undefined;
  const items = typeof value === "string" ? value.split(",") : Array.isArray(value) ? value : null;
  if (items === null || items.some((item) => typeof item !== "string")) return null;
  const lanes = [...new Set((items as string[]).map((item) => item.trim()))];
  return lanes.length > 0 && lanes.every((lane) => lane.length > 0) ? lanes : null;
}

export const PRIORITIES = ["p0", "p1", "p2", "p3"] as const;
export type Priority = (typeof PRIORITIES)[number];

/** PANT-2956: an optional priority. undefined when absent, null when present but not p0..p3. */
export function parsePriority(value: unknown): Priority | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return null;
  const normalized = value.trim().toLowerCase();
  return (PRIORITIES as readonly string[]).includes(normalized) ? (normalized as Priority) : null;
}

/** PANT-2956: an optional ISO timestamp. undefined when absent, null when present but unparseable. */
export function parseQueuedSince(value: unknown): string | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return null;
  return new Date(Date.parse(value)).toISOString();
}

/** PANT-2956: an optional attempt number. undefined when absent, null when present but not a positive integer. */
export function parseAttempt(value: unknown): number | undefined | null {
  if (value === undefined || value === null) return undefined;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

export interface RouteResult {
  multica_runtime_id?: string;
  decision_id: string | null;
  chosen_lane: string | null;
  ranked_candidates: ReadonlyArray<{ laneId: string; score: number }>;
  rationale: string;
  experiment_arm: string | null;
  policy_version: string | null;
  /** heimdall#123 — lanes withheld by the policy's excluded_lanes ([] when none). */
  excluded_lanes: readonly string[];
  /** heimdall#142 slice 3 — "queue" when the level gate left no lane (see RouteVerdict).
   * heimdall#136 — "downgrade" when the class policy served a lower tier than preferred (never below the floor). */
  verdict: "route" | "downgrade" | "queue" | "no_route";
  /** For a queue: the earliest reset Heimdall knows of for an allowed-level model; else null. */
  resets_at: string | null;
  /** The work class and levels the decision was judged under; null when the policy configures no levels. */
  work_class: string | null;
  allowed_levels: readonly Level[] | null;
  /** The chosen lane's routed-model level; null with no lane or no level config. */
  chosen_level: Level | null;
  /** Lanes withheld by the level gate ([] when none). */
  level_withheld: readonly LevelWithheldLane[];
  /** heimdall#142 slice 4 — the model to dispatch with on chosen_lane (a
   * per-task override; the agent row stays the preference). null with no lane. */
  model: string | null;
  /** The chosen lane's preferred model; equals `model` unless swapped. null with no lane. */
  preferred_model: string | null;
  /** Non-null when `model` is a swap away from `preferred_model`: the limit or toggle that caused it. */
  model_swap: ModelSwap | null;
  /** PANT-2064 — the chosen lane's declared provider. null with no lane. */
  provider: string | null;
  /** PANT-2064 — the agent CLI that drives the chosen lane's provider (PROVIDER_CLI); null with
   * no lane or a provider no CLI is known for, so a caller falls back explicitly instead of
   * spawning a guessed binary. */
  cli: string | null;
  /** heimdall#142 slice 5 — lanes in max-usage mode right now ([] when none). */
  max_usage_lanes: readonly string[];
  /** heimdall#142 slice 5 — true when candidates were narrowed to the max-usage lanes. */
  max_usage_preferred: boolean;
  /** PANT-2324 — the request's complexity (standard when omitted). */
  complexity: Complexity;
  /** PANT-2324 — how complexity routing picked `model`; null when the policy doesn't enable it or doesn't cover the work class. */
  model_selection: ModelSelection | null;
  /** PANT-4768 — present only for a credential_for request: the chosen lane's credential reference (never a value). */
  credential_ref?: string | null;
  /** heimdall#136 — ISO time to ask again on a queue under the class policy; null otherwise. Present only on a contract v2 request. */
  retry_after?: string | null;
  /** heimdall#136 — where retry_after came from. Present only on a contract v2 request. */
  retry_after_source?: RetryAfterSource | null;
  /** heimdall#136 — why a downgrade served a lower tier; null otherwise. Present only on a contract v2 request. */
  downgrade_reason?: string | null;
  /** heimdall#136 — the class rule the decision was judged under. Present only on a contract v2 request. */
  class_policy?: RouteClassPolicyDetail | null;
}

/** heimdall#136: the resolved class rule on a contract v2 result. */
export interface RouteClassPolicyDetail {
  work_class: string | null;
  tier_floor: Tier;
  tier_prefer: Tier;
  on_unavailable: ResolvedClassPolicy["on_unavailable"];
  free_form: boolean;
  /** The tier the candidates were taken at; null on a queue or no_route. */
  tier_target: Tier | null;
  /** The chosen lane's tier; null with no lane. */
  tier_served: Tier | null;
  /** candidate_lanes as sent; null when not sent. */
  candidate_lanes: readonly string[] | null;
}

// hdl-rr-03: one module-level ScoredStrategy instance — mirrors
// routingStrategies' own module-level lifetime, so the policy file and
// ledger DB connection load once, not per call. Always used for POST /route
// regardless of the globally active strategy (a caller hitting this
// endpoint is explicitly asking for the scored contract).
const scoredStrategyForRouteEndpoint = new ScoredStrategy();

/** hdl-ot-03: reuses the exact same module-level ledger connection getScoredRoute() writes to — GET /metrics reads through this, no second connection opened. */
export function getRoutingDecisionCounts(): ReturnType<ScoredStrategy["getDecisionCounts"]> {
  return scoredStrategyForRouteEndpoint.getDecisionCounts();
}

// heimdall#96: the routing strategies that write decisions to a ledger.
// Both go through one path so every routing surface in a process shares the
// file composeService() binds.
const ledgerBackedStrategies: ScoredStrategy[] = [
  scoredStrategyForRouteEndpoint,
  ...Object.values(routingStrategies).filter((strategy): strategy is ScoredStrategy => strategy instanceof ScoredStrategy),
];

/** Points every ledger-backed strategy at `path` — composeService() passes its StateStore's DB path. */
export function useRouteLedgerPath(path: string): void {
  for (const strategy of ledgerBackedStrategies) strategy.useLedgerPath(path);
}

/** Points every scored strategy, and the excluded_lanes filter, at the routing policy in `path` (undefined = the default path). Tests use it to simulate a missing policy (heimdall#95). */
export function useRoutePolicyPath(path: string | undefined): void {
  routePolicyPath = path;
  cachedFilters = null;
  for (const strategy of ledgerBackedStrategies) strategy.usePolicyPath(path);
}

export function closeRouteLedgers(): void {
  for (const strategy of ledgerBackedStrategies) strategy.closeLedger();
}

export interface RouteOutcomeEvent {
  decisionId: string;
  laneId: string;
  outcome: string | null;
  metadata: Record<string, JsonValue> | null;
}

export type RouteOutcomeListener = (event: RouteOutcomeEvent) => void;

const routeOutcomeListeners = new Set<RouteOutcomeListener>();

/** heimdall#96: composeService() listens here to feed outcomes to lane status. Returns an unsubscribe function. */
export function onRouteOutcome(listener: RouteOutcomeListener): () => void {
  routeOutcomeListeners.add(listener);
  return () => routeOutcomeListeners.delete(listener);
}

export interface RouteOutcomeInput {
  dispatchedLane?: string;
  agent?: string;
  pass?: string;
  decisionId: string;
  outcome?: string;
  actualCost?: number;
  metadata?: Record<string, JsonValue>;
}

export type ReportRouteOutcomeResult = { ok: true } | { ok: false; error: "unknown_decision" };

// hdl-rof-01: closes the loop RouteLedger was always designed for — a
// caller that got a decision_id from getScoredRoute() reports back what
// actually happened. Reuses the exact same ledger connection getScoredRoute()
// wrote the original decision to.
export function reportRouteOutcome(input: RouteOutcomeInput): ReportRouteOutcomeResult {
  const laneId = scoredStrategyForRouteEndpoint.getChosenLane(input.decisionId);
  // A fallback worker must not heal (or penalize) the lane we recommended.
  const attributed = laneId !== null && input.dispatchedLane === laneId;
  const recorded = scoredStrategyForRouteEndpoint.reportOutcome({
    dispatchedLane: input.dispatchedLane,
    agent: input.agent,
    pass: input.pass,
    attributed,
    decisionId: input.decisionId,
    outcome: input.outcome ?? null,
    actualCost: input.actualCost ?? null,
    metadata: input.metadata ?? null,
  });
  if (!recorded) return { ok: false, error: "unknown_decision" };

  if (attributed && laneId) {
    const event: RouteOutcomeEvent = {
      decisionId: input.decisionId,
      laneId,
      outcome: input.outcome ?? null,
      metadata: input.metadata ?? null,
    };
    for (const listener of routeOutcomeListeners) {
      try {
        listener(event);
      } catch (error) {
        // The outcome is already in the ledger; a listener failure must not
        // turn a recorded outcome into an error response.
        console.error(`reportRouteOutcome: outcome listener failed for decision ${input.decisionId}`, error);
      }
    }
  }
  return { ok: true };
}

export function getScoredRoute(
  request: RouteRequest,
  registry: LaneRegistry,
  store: StateStore,
  options: Omit<RouteOptions, "workClass" | "complexity"> = {},
): RouteResult {
  const complexity = request.complexity ?? DEFAULT_COMPLEXITY;
  const forCredential = request.credential_for !== undefined;
  const routing = forCredential
    ? getCredentialCandidates(registry, store, request.credential_for!, request.model, options.now ?? new Date())
    : getRoutingCandidates(registry, store, request.task_type, { ...options, workClass: request.work_class, complexity });
  requestDispatchProbes(registry, store);
  const now = options.now ?? new Date();
  const classStep = forCredential ? null : applyRequestClassPolicy(request, routing, registry, store, options, now);
  const { candidates, excludedLanes, levelGate, levelWithheld, candidateLevels } = routing;
  const queued = forCredential
    ? candidates.length === 0
    : classStep
      ? classStep.outcome.verdict === "queue"
      : isQueue(routing);
  // The scored strategy still runs on a queue, so the decision (and why no
  // lane was chosen) is in the ledger like every other no-route decision.
  const { lane, detail } = scoredStrategyForRouteEndpoint.selectRoute({
    taskType: request.task_type,
    candidates,
    store,
    taskId: request.task_id,
    excludedLanes,
    ...levelContext(routing),
    queued,
    ...(forCredential ? { ignoreHeadroomFloor: true } : {}),
  });

  const result: RouteResult = {
    decision_id: detail?.decisionId ?? null,
    chosen_lane: lane?.lane_id ?? null,
    ...(lane?.multica_runtime_id ? { multica_runtime_id: lane.multica_runtime_id } : {}),
    ranked_candidates: detail?.rankedCandidates ?? [],
    rationale: detail?.rationale ?? "",
    experiment_arm: detail?.experimentArm ?? null,
    policy_version: detail?.policyVersion ?? null,
    excluded_lanes: excludedLanes,
    verdict: lane ? (classStep?.outcome.verdict === "downgrade" ? "downgrade" : "route") : queued ? "queue" : "no_route",
    resets_at: queued ? routing.queueResetsAt : null,
    work_class: levelGate?.work_class ?? routing.complexity?.work_class ?? null,
    allowed_levels: levelGate?.allowed_levels ?? null,
    chosen_level: lane ? (candidateLevels.get(lane.lane_id) ?? null) : null,
    level_withheld: levelWithheld,
    ...routedModel(lane, routing, store, options.now),
    ...(forCredential && lane && request.model !== undefined ? { model: request.model, preferred_model: request.model, model_swap: null } : {}),
    ...(forCredential ? { credential_ref: lane?.credential_ref ?? null } : {}),
    ...routedCli(lane),
    max_usage_lanes: routing.maxUsageLanes,
    max_usage_preferred: routing.maxUsagePreferred,
    complexity,
    model_selection: routing.complexity ? modelSelection(routing.complexity, lane?.lane_id ?? null) : null,
  };
  if (classStep) {
    const { rule, outcome, tiers } = classStep;
    const tierServed = lane ? (tiers.get(lane.lane_id) ?? null) : null;
    result.retry_after = lane ? null : outcome.retry_after;
    result.retry_after_source = lane ? null : outcome.retry_after_source;
    result.downgrade_reason = lane ? outcome.downgrade_reason : null;
    result.work_class = result.work_class ?? request.work_class ?? rule.work_class;
    result.class_policy = {
      work_class: rule.work_class,
      tier_floor: rule.tier_floor,
      tier_prefer: rule.tier_prefer,
      on_unavailable: rule.on_unavailable,
      free_form: rule.free_form,
      tier_target: outcome.tier_target,
      tier_served: tierServed,
      candidate_lanes: request.candidate_lanes ?? null,
    };
    if (!lane && queued) result.resets_at = outcome.retry_after_source === "observed_reset" ? outcome.retry_after : routing.queueResetsAt;
  }
  if (result.decision_id !== null) {
    recordDecisionModel(result, request.workspace);
    recordDecisionTier(result, request, candidates, now);
  }
  return result;
}

/**
 * heimdall#136: contract v2 applies the class policy only when the request
 * sends one of the v2 fields (priority, tier_pin, candidate_lanes) and the
 * policy has the 1.1 class sections. A request without them is routed
 * exactly as before, so existing callers see no change.
 */
function usesClassPolicy(request: RouteRequest): boolean {
  return request.priority !== undefined || request.tier_pin !== undefined || request.candidate_lanes !== undefined;
}

/** The lowest level the level gate allows (the levels floor); null with no level gate. */
function levelFloor(gate: LevelGate | null): Tier | null {
  if (!gate || gate.allowed_levels.length === 0) return null;
  return [...gate.allowed_levels].sort((a, b) => LEVELS.indexOf(b) - LEVELS.indexOf(a))[0];
}

interface ClassStep {
  rule: ResolvedClassPolicy;
  outcome: ReturnType<typeof applyClassRouting<Lane>>;
  /** Tier of every lane in scope. */
  tiers: Map<string, Tier>;
}

/**
 * heimdall#136: narrows `routing.candidates` to the request's candidate_lanes,
 * then applies the class rule (work_class_tiers + priority_overrides + tier
 * pin, with the levels floor) before the scoring strategy. Mutates
 * `routing.candidates`. Returns null when contract v2 doesn't apply, in which
 * case `routing` is untouched.
 */
function applyRequestClassPolicy(
  request: RouteRequest,
  routing: RoutingCandidates,
  registry: LaneRegistry,
  store: StateStore,
  options: RouteOptions,
  now: Date,
): ClassStep | null {
  const { classPolicy, excluded } = getRoutePolicyFilters();
  const allowedIds = request.candidate_lanes ? new Set(request.candidate_lanes) : null;
  if (!usesClassPolicy(request)) return null;
  if (!classPolicy) {
    // A 1.0 policy has no class rules; candidate_lanes still narrows, and
    // never lets a lane outside the list through.
    if (allowedIds) routing.candidates = routing.candidates.filter((lane) => allowedIds.has(lane.lane_id));
    return null;
  }

  const tierByModel = classPolicy.tier_by_model;
  const tiers = new Map<string, Tier>();
  const tierOf = (lane: Lane): Tier => {
    let tier = tiers.get(lane.lane_id);
    if (tier === undefined) {
      tier = routing.candidateLevels.get(lane.lane_id) ?? getLaneTier(lane, store, tierByModel).tier;
      tiers.set(lane.lane_id, tier);
    }
    return tier;
  };
  const tiered = (lane: Lane): TieredLane<Lane> => ({ lane, lane_id: lane.lane_id, tier: tierOf(lane) });

  const candidates = routing.candidates.filter((lane) => !allowedIds || allowedIds.has(lane.lane_id)).map(tiered);
  const inScope = registry
    .list()
    .filter((lane) =>
      (!allowedIds || allowedIds.has(lane.lane_id)) &&
      !excluded.has(lane.lane_id) &&
      !options.excludeLanes?.has(lane.lane_id) &&
      store.getManualOverride(lane.lane_id) !== "disabled" &&
      (lane.credential !== null || subscription(lane) === "personal"))
    .map(tiered);

  const statuses = new Map(store.getAllCurrentStatuses().map((status) => [status.lane_id, status]));
  const limitsCache = new Map<string, ReturnType<StateStore["getLimits"]>>();
  const limitsOf = (laneId: string) => {
    let limits = limitsCache.get(laneId);
    if (!limits) {
      limits = store.getLimits(laneId, now);
      limitsCache.set(laneId, limits);
    }
    return limits;
  };
  const observedResetAt = (laneId: string): string | null => {
    const manual = store.getManualResetAt(laneId);
    if (manual) return manual;
    const status = statuses.get(laneId);
    if (status && status.status !== "up" && status.reset_at) return status.reset_at;
    const resets = limitsOf(laneId)
      .filter((limit) => limit.state === "exhausted" && limit.resets_at)
      .map((limit) => limit.resets_at!)
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    return resets[0] ?? null;
  };
  const observedUsedPercent = (laneId: string): number | null => {
    const used = limitsOf(laneId)
      .map((limit) => limit.used_percent)
      .filter((value): value is number => typeof value === "number");
    return used.length > 0 ? Math.max(...used) : null;
  };

  const rule = raiseFloor(
    resolveClassPolicy(classPolicy, request.work_class ?? request.task_type, request.priority, request.tier_pin),
    levelFloor(routing.levelGate),
  );
  const outcome = applyClassRouting<Lane>({
    rule,
    candidates,
    inScope,
    scopeFromRequest: allowedIds !== null,
    observedResetAt,
    levelResetsAt: routing.queueResetsAt,
    observedUsedPercent,
    premiumReserve: classPolicy.premium_reserve,
    queuedSince: request.queued_since,
    now,
  });
  routing.candidates = outcome.candidates;
  return { rule, outcome, tiers };
}

/** PANT-2956: the best level among `levels` (premium > standard > economy); null for none. */
function bestLevel(levels: readonly Level[] | null): Level | null {
  if (!levels || levels.length === 0) return null;
  return [...levels].sort((a, b) => LEVELS.indexOf(a) - LEVELS.indexOf(b))[0];
}

/**
 * PANT-2956 (heimdall#138): writes the decision's tier summary (priority,
 * tier requested and served, wait time, candidates after the tier filter)
 * onto its ledger row, for GET /routing-decisions and the routing-tier
 * metrics. heimdall#136: also tier_pin, candidate_lanes_sent and
 * downgrade_reason; on a contract v2 request the tier requested is the class
 * rule's preferred tier and the tier served is the chosen lane's tier.
 * Never throws.
 */
function recordDecisionTier(result: RouteResult, request: RouteRequest, candidates: readonly Lane[], now: Date): void {
  const waitMs = request.queued_since !== undefined ? Math.max(0, now.getTime() - Date.parse(request.queued_since)) : null;
  try {
    scoredStrategyForRouteEndpoint.recordTierSummary({
      decisionId: result.decision_id!,
      priority: request.priority ?? null,
      tier_requested: result.class_policy ? result.class_policy.tier_prefer : bestLevel(result.allowed_levels),
      tier_served: result.class_policy ? result.class_policy.tier_served : result.chosen_level,
      queued_since: request.queued_since ?? null,
      wait_ms: waitMs,
      attempt: request.attempt ?? null,
      candidate_lanes_after_tier: candidates.map((lane) => lane.lane_id),
      tier_pin: request.tier_pin ?? null,
      candidate_lanes_sent: request.candidate_lanes ?? null,
      downgrade_reason: result.downgrade_reason ?? null,
    });
  } catch (error) {
    console.error(`route: failed to record the tier summary for decision ${result.decision_id} in the ledger`, error);
  }
}

export const ROUTING_DECISIONS_DEFAULT_LIMIT = 50;
export const ROUTING_DECISIONS_MAX_LIMIT = 500;

export type RoutingDecisionQueryParse =
  | { ok: true; query: Parameters<ScoredStrategy["listRoutingDecisions"]>[0] }
  | { ok: false; error: string; message: string };

/** PANT-2956: GET /routing-decisions' query string: work_class, priority, since (ISO), limit, cursor. */
export function parseRoutingDecisionQuery(params: URLSearchParams): RoutingDecisionQueryParse {
  const rawLimit = params.get("limit");
  const limit = rawLimit === null ? ROUTING_DECISIONS_DEFAULT_LIMIT : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > ROUTING_DECISIONS_MAX_LIMIT) {
    return { ok: false, error: "invalid_limit", message: `limit must be an integer from 1 to ${ROUTING_DECISIONS_MAX_LIMIT}` };
  }
  const rawPriority = params.get("priority");
  const priority = rawPriority === null || rawPriority === "" ? undefined : parsePriority(rawPriority);
  if (priority === null) return { ok: false, error: "invalid_priority", message: `priority must be one of ${PRIORITIES.join(", ")}` };
  const rawSince = params.get("since");
  const since = rawSince === null || rawSince === "" ? undefined : parseQueuedSince(rawSince);
  if (since === null) return { ok: false, error: "invalid_since", message: "since must be an ISO 8601 timestamp" };
  const workClass = params.get("work_class")?.trim() || undefined;
  return { ok: true, query: { work_class: workClass, priority, since, limit, cursor: params.get("cursor") || null } };
}

/** PANT-2956: GET /routing-decisions, read through the same ledger connection POST /route writes to. */
export function listRoutingDecisions(query: Parameters<ScoredStrategy["listRoutingDecisions"]>[0]): ReturnType<ScoredStrategy["listRoutingDecisions"]> {
  return scoredStrategyForRouteEndpoint.listRoutingDecisions(query);
}

/** PANT-2956: the routing-tier series GET /metrics renders. */
export function getRoutingTierMetrics(): ReturnType<ScoredStrategy["getTierMetrics"]> {
  return scoredStrategyForRouteEndpoint.getTierMetrics();
}

/** PANT-2325: workspace labels are free text from callers; keep them short and plain. */
export function normalizeWorkspace(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "" ? null : trimmed.slice(0, 64);
}

/**
 * PANT-2325: writes what the decision dispatched (model, complexity, work
 * class, and the fallback cause when the model isn't the preferred one) onto
 * its ledger row, for GET /reports/model-mix. Routing is critical-path: a
 * failed write is logged, never thrown.
 */
function recordDecisionModel(result: RouteResult, workspace: string | undefined): void {
  const selection = result.model_selection;
  try {
    scoredStrategyForRouteEndpoint.recordModelSelection({
      decisionId: result.decision_id!,
      verdict: result.verdict,
      complexity: result.complexity,
      work_class: result.work_class ?? selection?.work_class ?? null,
      model: result.model,
      desired_model: selection?.desired_model ?? result.preferred_model,
      model_reason: selection?.reason ?? null,
      fallback_type: result.model_swap?.cause.type ?? null,
      workspace: normalizeWorkspace(workspace),
    });
  } catch (error) {
    console.error(`route: failed to record the model selection for decision ${result.decision_id} in the ledger`, error);
  }
}

function modelSelection(outcome: ComplexityOutcome, laneId: string | null): ModelSelection {
  const pace = laneId !== null ? outcome.fablePace.get(laneId) : outcome.fablePace.values().next().value;
  return {
    work_class: outcome.work_class,
    complexity: outcome.complexity,
    desired_model: outcome.desired_model,
    model: laneId !== null ? outcome.model : null,
    reason: outcome.reason,
    fable_pace: pace ?? null,
    subscriptions_preferred: outcome.subscriptionsPreferred,
  };
}

const DISPATCH_PROBE_STATUSES: readonly string[] = ["degraded", "down", "out_of_credit"];

/**
 * PANT-2105: a dispatch (POST /route, MCP route selection) is an event signal
 * for every lane it could not use because the lane is suspect. Each such lane
 * is asked for an immediate probe, so a lane that has recovered is back in the
 * pool for the next dispatch instead of after its scheduler's next tick. The
 * scheduler decides whether to actually probe (throttled to once per base
 * interval, never while a known reset time is pending or auth_failed is backed
 * off). A lane the operator disabled is skipped: probing it changes nothing.
 * GET /available-route is a read-only query and does not trigger probes.
 */
function requestDispatchProbes(registry: LaneRegistry, store: StateStore): void {
  for (const lane of registry.list()) {
    if (lane.credential === null || subscription(lane) === "personal" || store.getManualOverride(lane.lane_id) === "disabled") continue;
    const status = store.getCurrentStatus(lane.lane_id)?.status;
    if (status && DISPATCH_PROBE_STATUSES.includes(status)) requestProbe(lane.lane_id, "dispatch_suspect");
  }
}

/**
 * PANT-2064: lane `provider` -> the agent CLI that drives it, so POST /route's answer is
 * dispatchable on its own. Moved here from Pantheon core's retired route facade
 * (pantheon-v2 core/api/route.ts), which added it from GET /lanes; the same table Minerva's
 * src/driver.ts RUNTIME_CLI holds: gemini, grok and openrouter run through opencode.
 */
export const PROVIDER_CLI: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "codex",
  gemini: "opencode",
  grok: "opencode",
  openrouter: "opencode",
  opencode: "opencode",
};

/** The CLI for a lane provider, or null when none is known (case-insensitive). */
export function cliForProvider(provider: string): string | null {
  return PROVIDER_CLI[provider.trim().toLowerCase()] ?? null;
}

function routedCli(lane: Lane | null): Pick<RouteResult, "provider" | "cli"> {
  const provider = lane?.provider.trim() || null;
  return { provider, cli: provider ? cliForProvider(provider) : null };
}

function routedModel(
  lane: Lane | null,
  routing: RoutingCandidates,
  store: StateStore,
  now?: Date,
): Pick<RouteResult, "model" | "preferred_model" | "model_swap"> {
  if (!lane) return { model: null, preferred_model: null, model_swap: null };
  const complexity = routing.complexity;
  if (complexity && complexity.model !== null) {
    // PANT-2324: the preference is the work class's model for this
    // complexity, not the lane's configured one; a fallback names its cause.
    const cause = complexity.fallbackCauses.get(lane.lane_id) ?? null;
    const level = routing.candidateLevels.get(lane.lane_id) ?? "premium";
    return {
      model: complexity.model,
      preferred_model: complexity.desired_model,
      model_swap: cause ? { lane_id: lane.lane_id, preferred_model: complexity.desired_model, model: complexity.model, level, cause } : null,
    };
  }
  const preferred = resolveLaneModel(lane, store, now).model;
  const swap = routing.swaps.get(lane.lane_id) ?? null;
  return { model: swap ? swap.model : preferred, preferred_model: preferred, model_swap: swap };
}

/**
 * PANT-2325 — the Fable vs Opus model-mix and limit-hit report over the
 * `days` before `now`, from the shared route ledger. Models are classified by
 * the routing policy's complexity_routing ids when the section is present
 * (enabled or not), else by their names.
 */
export function getModelMixReport(days: number = DEFAULT_REPORT_DAYS, now: Date = new Date()): ModelMixReport {
  const { since, until } = reportWindow(now, days);
  const rows = scoredStrategyForRouteEndpoint.listModelMixRows(since, until);
  const policy = loadComplexityModels();
  return buildModelMixReport(rows, { now, days, fableModel: policy?.fable_model ?? null, opusModel: policy?.opus_model ?? null });
}

function loadComplexityModels(): { fable_model: string; opus_model: string } | null {
  try {
    return PolicyLoader.load(routePolicyPath).complexity_routing ?? null;
  } catch {
    return null;
  }
}

/** heimdall#142 slice 4 — the most recent swaps and swap-backs from the route ledger, newest first. */
export function listModelSwapEvents(limit?: number): ReturnType<ScoredStrategy["listModelSwapEvents"]> {
  return scoredStrategyForRouteEndpoint.listModelSwapEvents(limit);
}

export interface ModelSwapsReport {
  /** Lanes routing a model other than their preferred one right now. */
  current: Array<{ lane_id: string; preferred_model: string; model: string; cause: JsonValue; swapped_at: string }>;
  /** Recent swaps and swap-backs from the route ledger, newest first, each with its causing limit. */
  events: ReturnType<ScoredStrategy["listModelSwapEvents"]>;
}

/** heimdall#142 slice 4 — what GET /model-swaps and MCP heimdall.route.modelSwaps report. */
export function getModelSwapsReport(store: StateStore, limit: number = 50): ModelSwapsReport {
  return {
    current: store.getLaneModelSwaps().map((row) => {
      let cause: JsonValue = null;
      try {
        cause = JSON.parse(row.cause) as JsonValue;
      } catch {
        cause = null;
      }
      return { lane_id: row.lane_id, preferred_model: row.preferred_model, model: row.swapped_to, cause, swapped_at: row.swapped_at };
    }),
    events: listModelSwapEvents(limit),
  };
}

function recordSwapEvent(event: Parameters<ScoredStrategy["recordModelSwapEvent"]>[0]): void {
  scoredStrategyForRouteEndpoint.recordModelSwapEvent(event);
}
